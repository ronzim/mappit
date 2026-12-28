import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const cli = path.resolve(__dirname, '../dist/cli.js');
const fixtures = path.resolve(__dirname, '../../../fixtures');

// Let ora use its interactive path in a child process, even on CI. Keep every
// frame in the captured output instead of overwriting the preceding line.
const terminal = `
    delete process.env.CI;
    process.env.TERM = 'xterm';
    Object.assign(process.stdout, {
        isTTY: true, columns: 100, clearLine() {}, cursorTo() {}, moveCursor() {},
    });
    require(process.argv[1]);
`;

function run(args: string[], interactive = true): string {
    const options = interactive ? ['-e', terminal] : [];
    return execFileSync(process.execPath, [...options, cli, 'load', ...args], {
        encoding: 'utf-8',
        timeout: 15_000,
    });
}

describe('CLI — progress', () => {
    it('counts monthly files, requested filters and export steps in order', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mappit-progress-'));
        try {
            for (const month of ['JANUARY', 'FEBRUARY']) {
                fs.copyFileSync(
                    path.join(fixtures, '2024_JANUARY.json'),
                    path.join(dir, `2024_${month}.json`),
                );
            }
            const output = path.join(dir, 'filtered.json');
            const out = run([
                dir, '--filter-area', '0,0,90,180', '--filter-activity', 'WALKING',
                '--export', output,
            ]);
            const steps = [...out.matchAll(/(Reading months|Filtering|Exporting json) \[[#-]+\] (\d+\/\d+)/g)];
            expect(steps.map(([, phase, count]) => `${phase} ${count}`)).toEqual([
                'Reading months 0/2', 'Reading months 1/2', 'Reading months 2/2',
                'Filtering 0/2', 'Filtering 1/2', 'Filtering 2/2',
                'Exporting json 0/2', 'Exporting json 1/2', 'Exporting json 2/2',
            ]);
            expect(out).toContain('Written json');
            expect(JSON.parse(fs.readFileSync(output, 'utf-8')).source).toBe('takeout-monthly');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('distinguishes reading, parsing and normalizing a single input', () => {
        const out = run([path.join(fixtures, 'records.json')]);
        expect(out).toContain('0/3 — reading file');
        expect(out).toContain('1/3 — parsing JSON');
        expect(out).toContain('2/3 — normalizing');
        expect(out).toMatch(/Loading \[#+\] 3\/3/);
        expect(out).toContain('Loaded records');
    });

    it('does not report a completed export if the write fails', () => {
        const input = path.join(fixtures, 'records.json');
        const result = spawnSync(
            process.execPath,
            ['-e', terminal, cli, 'load', input, '--export', path.join(input, 'out.json')],
            { encoding: 'utf-8', timeout: 15_000 },
        );
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('1/2 — writing file');
        expect(result.stdout).not.toContain('2/2');
        expect(result.stdout).not.toContain('Written json');
    });

    it('keeps progress frames out of redirected output', () => {
        const out = run([path.join(fixtures, 'records.json'), '--filter-activity', 'WALKING'], false);
        expect(out).toContain('Loaded records');
        expect(out).toContain('Filtered');
        expect(out).not.toMatch(/\[[#-]+\]|\r/);
    });
});
