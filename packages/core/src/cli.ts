#!/usr/bin/env node
/**
 * mappit-core CLI
 *
 * Usage examples:
 *   mappit-core load <path>                                       # auto-detect & show summary
 *   mappit-core load <path> --format records
 *   mappit-core load <path> --filter-date 2024-01-01 2024-06-30
 *   mappit-core load <path> --filter-area 45.0,9.0,46.0,10.0
 *   mappit-core load <path> --filter-activity WALKING,CYCLING
 *   mappit-core load <path> --export output.json
 *   mappit-core load <path> --export output.kml
 *   mappit-core load <path> --export output.geojson               # also .csv
 *   mappit-core load <path> --export route.e7.json                # E7 locations (travel blog)
 *   mappit-core load <path> --export out.json --export-format e7
 *   mappit-core load <path> --stats
 *   mappit-core load <path> --quality                             # validation + quality metrics
 *   mappit-core load <path> --sanitize --export clean.json        # drop invalid items
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import ora from 'ora';

import { VERSION } from './index';
import { parseAuto } from './loaders/auto-detect';
import { parseRecords } from './loaders/records';
import { parseTimelineStandard } from './loaders/timeline-standard';
import { parseTimelineSemantic } from './loaders/timeline-semantic';
import { parseTimelineIos } from './loaders/timeline-ios';
import { parseTakeoutMonthly } from './loaders/takeout-monthly';
import { filterByDateRange, filterByArea, filterByActivityType } from './filters';
import type { BoundingBox } from './filters';
import { computeSummary, computeYearlySummary } from './stats';
import { validateDataset, sanitizeDataset, computeQualityMetrics } from './quality';
import { exportDataset, exportFormatFromPath, EXPORT_FORMATS } from './exporters';
import type { ExportFormat } from './exporters';
import type { MappitDataset, DataSource } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The CLI is synchronous: ora's timer cannot repaint between these steps.
// In a pipe or on CI, ora prints one line per phase and never starts spinning.
function progress(
    spinner: ora.Ora,
    phase: string,
    completed: number,
    total: number,
    detail?: string,
): void {
    if (!spinner.isSpinning) return;
    const width = 16;
    const filled = Math.floor((completed / total) * width);
    const bar = '#'.repeat(filled) + '-'.repeat(width - filled);
    spinner.text = `${phase} [${bar}] ${completed}/${total}${detail ? ` — ${detail}` : ''}`;
    spinner.render();
}

function die(spinner: ora.Ora, msg: string): never {
    spinner.stop();
    process.stderr.write(`Error: ${msg}\n`);
    process.exit(1);
}

/** Read and normalize a single file or discover the contents of a Takeout directory. */
function loadInput(filePath: string, spinner: ora.Ora, format?: string): MappitDataset {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
        die(spinner, `file or directory not found: ${resolved}`);
    }
    if (fs.statSync(resolved).isDirectory()) {
        return loadDirectory(resolved, spinner);
    }

    return loadFile(resolved, spinner, format);
}

function loadFile(resolved: string, spinner: ora.Ora, format?: string): MappitDataset {
    progress(spinner, 'Loading', 0, 3, 'reading file');
    const raw = fs.readFileSync(resolved, 'utf-8');
    progress(spinner, 'Loading', 1, 3, 'parsing JSON');
    const data: unknown = JSON.parse(raw);
    progress(spinner, 'Loading', 2, 3, 'normalizing');
    const dataset = parseDataset(data, format);
    progress(spinner, 'Loading', 3, 3);
    return dataset;
}

/**
 * Recursively collect files matching a pattern from a directory tree.
 */
function findFilesRecursive(dir: string, pattern: RegExp): string[] {
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        // Skip Zone.Identifier files and hidden files
        if (entry.name.includes(':') || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findFilesRecursive(full, pattern));
        } else if (pattern.test(entry.name)) {
            results.push(full);
        }
    }
    return results;
}

/**
 * Load data from a Takeout directory (or any directory containing supported files).
 *
 * Discovery strategy (first match wins):
 * 1. YYYY_MONTH.json files anywhere in the tree → parseTakeoutMonthly
 * 2. Records.json anywhere in the tree → parseRecords
 * 3. Timeline.json anywhere in the tree → parseAuto
 */
function loadDirectory(resolved: string, spinner: ora.Ora): MappitDataset {
    // 1 — Look for monthly files (e.g. 2024_JANUARY.json) anywhere in the tree
    const monthlyFiles = findFilesRecursive(resolved, /^\d{4}_[A-Z]+\.json$/i);
    if (monthlyFiles.length > 0) {
        const fileMap = new Map<string, unknown>();
        const total = monthlyFiles.length;
        progress(spinner, 'Reading months', 0, total);
        for (const [i, f] of monthlyFiles.entries()) {
            const key = path.basename(f, '.json');
            const raw = fs.readFileSync(f, 'utf-8');
            fileMap.set(key, JSON.parse(raw) as unknown);
            const read = i + 1;
            progress(spinner, 'Reading months', read, total, read === total ? 'merging' : undefined);
        }
        return parseTakeoutMonthly(fileMap);
    }

    // 2 — Look for Records.json or Timeline.json anywhere in the tree
    for (const name of ['Records.json', 'Timeline.json']) {
        const found = findFilesRecursive(resolved, new RegExp(`^${name}$`, 'i'));
        if (found.length > 0) {
            return loadFile(found[0], spinner);
        }
    }

    die(spinner, `no supported files found in ${resolved}`);
}

/** Parse data using a specific format or auto-detect. */
function parseDataset(data: unknown, format?: string): MappitDataset {
    if (format) {
        switch (format as DataSource) {
            case 'records':
                return parseRecords(data);
            case 'timeline-standard':
                return parseTimelineStandard(data);
            case 'timeline-semantic':
                return parseTimelineSemantic(data);
            case 'timeline-ios':
                return parseTimelineIos(data);
            default:
                throw new Error(
                    `unknown format "${format}". Valid: records, timeline-standard, timeline-semantic, timeline-ios`,
                );
        }
    }

    return parseAuto(data);
}

/**
 * Pretty-print dataset summary to stdout.
 */
function printSummary(ds: MappitDataset): void {
    const s = computeSummary(ds);

    console.log('\n  Dataset Summary');
    console.log('─'.repeat(45));
    console.log(`Source format:     ${ds.source}`);
    console.log(`Date range:        ${s.dateRange.min || '—'}  →  ${s.dateRange.max || '—'}`);
    console.log(`Raw points:        ${s.totalPoints.toLocaleString()}`);
    console.log(`Timeline entries:  ${(s.visits + s.activities).toLocaleString()}`);
    console.log(`  Visits:          ${s.visits.toLocaleString()}`);
    console.log(`  Activities:      ${s.activities.toLocaleString()}`);
    console.log(`Unique places:     ${s.uniquePlaces.toLocaleString()}`);
    console.log(`Total distance:    ${(s.totalDistanceMeters / 1000).toFixed(1)} km`);

    if (Object.keys(s.distanceByActivity).length > 0) {
        console.log('\nDistance by activity:');
        const sorted = Object.entries(s.distanceByActivity).sort(
            (a, b) => b[1] - a[1],
        );
        for (const [type, meters] of sorted) {
            console.log(
                `  ${type.padEnd(20)} ${(meters / 1000).toFixed(1).padStart(10)} km`,
            );
        }
    }

    const yearly = computeYearlySummary(ds);
    if (yearly.length > 1) {
        console.log('\nYearly breakdown:');
        for (const y of yearly) {
            const ys = y.summary;
            console.log(
                `  ${y.label}:  ${ys.visits} visits, ${ys.activities} activities, ${(ys.totalDistanceMeters / 1000).toFixed(0)} km`,
            );
        }
    }

    console.log();
}

/**
 * Pretty-print validation report and quality metrics to stdout.
 */
function printQuality(ds: MappitDataset): void {
    const v = validateDataset(ds);
    const q = computeQualityMetrics(ds);

    console.log('\n  Data Quality');
    console.log('─'.repeat(45));
    console.log(`Validation:        ${v.valid ? 'ok' : `${v.issueCount.toLocaleString()} issues`}`);
    for (const [reason, count] of Object.entries(v.byReason)) {
        if (count > 0) console.log(`  ${reason.padEnd(20)} ${count.toLocaleString().padStart(10)}`);
    }

    const cov = q.activityPathCoverage;
    if (cov.ratio !== null) {
        console.log(
            `Activities w/ path: ${cov.withPath.toLocaleString()} / ${cov.activities.toLocaleString()} (${(cov.ratio * 100).toFixed(1)}%)`,
        );
    }

    if (q.accuracy) {
        const a = q.accuracy;
        console.log(`Accuracy (m):      median ${a.median}, p90 ${a.p90}, max ${a.max}`);
        for (const b of a.buckets) {
            console.log(`  ${b.label.padEnd(20)} ${b.count.toLocaleString().padStart(10)}`);
        }
    }

    const g = q.gaps;
    if (g.basis !== 'none') {
        console.log(
            `Gaps > ${g.thresholdMinutes} min:     ${g.count.toLocaleString()} (${g.totalHours.toFixed(1)} h, on ${g.basis})`,
        );
        for (const gap of g.largest) {
            console.log(`  ${gap.start} → ${gap.end}  ${gap.hours.toFixed(1)} h`);
        }
    }

    console.log();
}

/**
 * Apply all filters specified via CLI flags.
 */
function applyFilters(
    ds: MappitDataset,
    spinner: ora.Ora,
    filterDate?: string[],
    filterArea?: string,
    filterActivity?: string,
): MappitDataset {
    let result = ds;
    const total = [filterDate, filterArea, filterActivity].filter(Boolean).length;
    let completed = 0;

    if (filterDate && filterDate.length >= 2) {
        progress(spinner, 'Filtering', completed, total, 'date');
        const [start, end] = filterDate;
        result = filterByDateRange(result, start, end);
        completed++;
    }

    if (filterArea) {
        progress(spinner, 'Filtering', completed, total, 'area');
        const parts = filterArea.split(',').map(Number);
        if (parts.length !== 4 || parts.some(isNaN)) {
            die(spinner, '--filter-area expects 4 comma-separated numbers: south,west,north,east');
        }
        const [south, west, north, east] = parts;
        const bounds: BoundingBox = { south, west, north, east };
        result = filterByArea(result, bounds);
        completed++;
    }

    if (filterActivity) {
        progress(spinner, 'Filtering', completed, total, 'activity');
        const types = filterActivity.split(',').map((t) => t.trim());
        result = filterByActivityType(result, types);
        completed++;
    }

    progress(spinner, 'Filtering', completed, total);
    return result;
}

// ---------------------------------------------------------------------------
// CLI definition
// ---------------------------------------------------------------------------

/**
 * Entry point for the mappit-core CLI.
 *
 * Parses command-line arguments via yargs and orchestrates loading,
 * filtering, statistics, and export operations.
 *
 * @param argv - Optional array of arguments (defaults to `process.argv`).
 */
export function run(argv?: string[]): void {
    const args = argv ?? hideBin(process.argv);

    yargs(args)
        .scriptName('mappit-core')
        .version(VERSION)
        .usage('$0 <command> [options]')
        .command(
            'load <path>',
            'Load a Google Location History file or directory',
            (y) =>
                y
                    .positional('path', {
                        describe: 'Path to a JSON file or Takeout directory',
                        type: 'string',
                        demandOption: true,
                    })
                    .option('format', {
                        alias: 'f',
                        describe: 'Force a specific format instead of auto-detecting',
                        choices: [
                            'records',
                            'timeline-standard',
                            'timeline-semantic',
                            'timeline-ios',
                        ] as const,
                        type: 'string',
                    })
                    .option('filter-date', {
                        alias: 'd',
                        describe: 'Filter by date range (two ISO dates)',
                        type: 'string',
                        array: true,
                        nargs: 2,
                    })
                    .option('filter-area', {
                        alias: 'a',
                        describe: 'Filter by bounding box: south,west,north,east',
                        type: 'string',
                    })
                    .option('filter-activity', {
                        describe:
                            'Filter by activity types (comma-separated, e.g. WALKING,CYCLING)',
                        type: 'string',
                    })
                    .option('export', {
                        alias: 'e',
                        describe:
                            'Export to file; format from the extension: .json, .kml, .geojson, .csv, .e7.json (E7 locations)',
                        type: 'string',
                    })
                    .option('export-format', {
                        describe: 'Force the export format instead of using the file extension',
                        choices: EXPORT_FORMATS,
                        type: 'string',
                    })
                    .option('stats', {
                        alias: 's',
                        describe: 'Print summary statistics',
                        type: 'boolean',
                        default: false,
                    })
                    .option('quality', {
                        alias: 'q',
                        describe: 'Print validation report and data quality metrics',
                        type: 'boolean',
                        default: false,
                    })
                    .option('sanitize', {
                        describe: 'Drop invalid points and timeline entries before filtering',
                        type: 'boolean',
                        default: false,
                    }),
            (cmdArgv) => {
                const spinner = ora({ stream: process.stdout });

                try {
                    // 1 — Load
                    spinner.start('Loading data…');
                    let ds = loadInput(cmdArgv.path, spinner, cmdArgv.format);
                    spinner.succeed(
                        `Loaded ${ds.source} — ${ds.points.length} points, ${ds.timeline.length} timeline entries`,
                    );

                    // 1b — Sanitize
                    if (cmdArgv.sanitize) {
                        const before = ds.points.length + ds.timeline.length;
                        ds = sanitizeDataset(ds);
                        const removed = before - ds.points.length - ds.timeline.length;
                        spinner.succeed(
                            `Sanitized — ${removed} invalid ${removed === 1 ? 'item' : 'items'} removed`,
                        );
                    }

                    // 2 — Filter
                    const hasFilters =
                        cmdArgv.filterDate || cmdArgv.filterArea || cmdArgv.filterActivity;
                    if (hasFilters) {
                        spinner.start('Applying filters…');
                        ds = applyFilters(
                            ds,
                            spinner,
                            cmdArgv.filterDate as string[] | undefined,
                            cmdArgv.filterArea,
                            cmdArgv.filterActivity,
                        );
                        spinner.succeed(
                            `Filtered — ${ds.points.length} points, ${ds.timeline.length} timeline entries`,
                        );
                    }

                    // 3 — Stats
                    if (cmdArgv.stats || (!cmdArgv.export && !hasFilters && !cmdArgv.quality)) {
                        printSummary(ds);
                    }
                    if (cmdArgv.quality) {
                        printQuality(ds);
                    }

                    // 4 — Export
                    if (cmdArgv.export) {
                        const format =
                            (cmdArgv.exportFormat as ExportFormat | undefined) ??
                            exportFormatFromPath(cmdArgv.export);
                        const phase = `Exporting ${format}`;
                        spinner.start(`${phase} to ${cmdArgv.export}…`);
                        progress(spinner, phase, 0, 2, 'serializing');
                        const output = exportDataset(ds, format);
                        progress(spinner, phase, 1, 2, 'writing file');
                        fs.writeFileSync(cmdArgv.export, output, 'utf-8');
                        progress(spinner, phase, 2, 2);
                        spinner.succeed(`Written ${format} to ${cmdArgv.export}`);
                    }
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    spinner.fail(msg);
                    process.exit(1);
                }
            },
        )
        .demandCommand(1, 'Please specify a command (e.g. "load")')
        .strict()
        .help()
        .alias('h', 'help')
        .parseSync();
}

run();
