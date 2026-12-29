/**
 * Dataset transformation functions.
 *
 * All transforms return **new** objects — inputs are never mutated.
 */

import { distance } from './geo';
import { sanitizeDataset } from './quality';
import type {
    MappitDataset,
    LocationPoint,
    ActivitySegment,
    PlaceVisit,
    TimelineEntry,
} from './types';

// ---------------------------------------------------------------------------
// simplifyDataset
// ---------------------------------------------------------------------------

/**
 * Produce a trimmed copy of a dataset with only the essential fields.
 *
 * - **Points**: keeps `timestamp`, `lat`, `lng`, `velocity`, `heading`,
 *   `activityType`.
 * - **Timeline visits**: keeps `type`, `startTime`, `endTime`, `lat`, `lng`,
 *   `name`, `placeId`.
 * - **Timeline activities**: keeps `type`, `startTime`, `endTime`,
 *   `activityType`, `distanceMeters`, `startLocation`, `endLocation` and a
 *   simplified path (coordinates only, no extra metadata).
 */
export function simplifyDataset(dataset: MappitDataset): MappitDataset {
    const points: LocationPoint[] = dataset.points.map((p) => ({
        timestamp: p.timestamp,
        lat: p.lat,
        lng: p.lng,
        velocity: p.velocity,
        heading: p.heading,
        activityType: p.activityType,
    }));

    const timeline = dataset.timeline.map((entry) => {
        if (entry.type === 'visit') {
            const v: PlaceVisit = {
                type: 'visit',
                startTime: entry.startTime,
                endTime: entry.endTime,
                lat: entry.lat,
                lng: entry.lng,
                name: entry.name,
                placeId: entry.placeId,
            };
            return v;
        }

        const act = entry as ActivitySegment;
        const simplified: ActivitySegment = {
            type: 'activity',
            startTime: act.startTime,
            endTime: act.endTime,
            activityType: act.activityType,
            distanceMeters: act.distanceMeters,
            startLocation: { ...act.startLocation },
            endLocation: { ...act.endLocation },
            path: act.path.map((pt) => ({ lat: pt.lat, lng: pt.lng })),
        };
        return simplified;
    });

    return {
        source: dataset.source,
        dateRange: { ...dataset.dateRange },
        points,
        timeline,
    };
}

// ---------------------------------------------------------------------------
// timelineToPoints
// ---------------------------------------------------------------------------

/**
 * Explode timeline entries into flat `LocationPoint[]` records.
 *
 * - **Visits** produce a single point at the visit coordinates, with the
 *   `startTime` as timestamp.
 * - **Activities** produce one point per path waypoint. If a waypoint has
 *   a `timestamp` it is used; otherwise the segment's `startTime` is used.
 *
 * The resulting points are appended to any existing `points` in the dataset.
 * The `timeline` array is left intact (we only *add* to points).
 */
export function timelineToPoints(dataset: MappitDataset): MappitDataset {
    const extraPoints: LocationPoint[] = [];

    for (const entry of dataset.timeline) {
        if (entry.type === 'visit') {
            extraPoints.push({
                timestamp: entry.startTime,
                lat: entry.lat,
                lng: entry.lng,
                activityType: 'STATIONARY',
            });
        } else {
            const act = entry as ActivitySegment;
            for (const pt of act.path) {
                extraPoints.push({
                    timestamp: pt.timestamp ?? act.startTime,
                    lat: pt.lat,
                    lng: pt.lng,
                    activityType: act.activityType,
                });
            }
        }
    }

    const allPoints = [...dataset.points, ...extraPoints];

    // Sort by timestamp ascending
    allPoints.sort(
        (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

    // Recompute date range
    const timestamps = allPoints.map((p) => p.timestamp).filter(Boolean);
    timestamps.sort();
    const min = timestamps[0] ?? dataset.dateRange.min;
    const max = timestamps[timestamps.length - 1] ?? dataset.dateRange.max;

    return {
        source: dataset.source,
        dateRange: { min, max },
        points: allPoints,
        timeline: dataset.timeline,
    };
}

// ---------------------------------------------------------------------------
// recordsToTimeline
// ---------------------------------------------------------------------------

const VISIT_RADIUS_METERS = 100;
const MIN_VISIT_MS = 5 * 60_000;
const MAX_GAP_MS = 60 * 60_000;

/**
 * Infer a timeline from Records.json without changing the raw points or
 * replacing an existing timeline. Only valid fixes participate.
 *
 * Consecutive fixes within 100 m of the first fix for at least five minutes
 * form a visit at that fix. The paths between visits have no inferred travel
 * mode. A gap of more than an hour breaks both visits and paths.
 */
export function recordsToTimeline(dataset: MappitDataset): MappitDataset {
    if (dataset.timeline.length || dataset.points.length < 2) return { ...dataset };

    const samples = sanitizeDataset(dataset).points
        .map(point => ({ point, time: Date.parse(point.timestamp) }))
        .sort((a, b) => a.time - b.time);
    const timeline: TimelineEntry[] = [];

    function addActivity(start: number, end: number): void {
        if (samples[start].time === samples[end].time) return;
        const first = samples[start].point;
        const last = samples[end].point;
        const path: ActivitySegment['path'] = [];
        let distanceMeters = 0;
        for (let i = start; i <= end; i++) {
            const { lat, lng, timestamp } = samples[i].point;
            path.push({ lat, lng, timestamp });
            if (i > start) distanceMeters += distance(samples[i - 1].point, samples[i].point);
        }
        if (!distanceMeters) return;
        timeline.push({
            type: 'activity',
            startTime: first.timestamp,
            endTime: last.timestamp,
            activityType: 'UNKNOWN',
            distanceMeters,
            startLocation: { lat: first.lat, lng: first.lng },
            endLocation: { lat: last.lat, lng: last.lng },
            path,
        });
    }

    let tripStart = 0;
    let clusterStart = 0;
    for (let i = 1; i <= samples.length; i++) {
        const first = samples[clusterStart];
        const last = samples[i - 1];
        const next = samples[i];
        const interrupted = !next || next.time - last.time > MAX_GAP_MS;
        if (!interrupted && distance(first.point, next.point) <= VISIT_RADIUS_METERS) continue;

        if (last.time - first.time >= MIN_VISIT_MS) {
            // Share the arrival and departure fixes with the adjoining paths.
            addActivity(tripStart, clusterStart);
            timeline.push({
                type: 'visit',
                startTime: first.point.timestamp,
                endTime: last.point.timestamp,
                lat: first.point.lat,
                lng: first.point.lng,
            });
            tripStart = i - 1;
        }
        if (interrupted) {
            addActivity(tripStart, i - 1);
            tripStart = i;
        }
        clusterStart = i;
    }
    return { ...dataset, timeline };
}
