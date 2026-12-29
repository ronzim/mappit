import { describe, it, expect } from 'vitest';
import { computeSummary, parseRecords, recordsToTimeline } from '../src';
import { simplifyDataset, timelineToPoints } from '../src/transforms';
import type { MappitDataset } from '../src/types';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

function makeDataset(): MappitDataset {
    return {
        source: 'timeline-standard',
        dateRange: { min: '2024-01-05T09:00:00Z', max: '2024-01-10T13:00:00Z' },
        points: [
            {
                timestamp: '2024-01-05T10:00:00Z',
                lat: 45.0,
                lng: 9.0,
                accuracy: 15,
                velocity: 1.2,
                heading: 90,
                altitude: 120,
                source: 'GPS',
                activityType: 'WALKING',
                activityConfidence: 80,
            },
        ],
        timeline: [
            {
                type: 'visit' as const,
                startTime: '2024-01-05T09:00:00Z',
                endTime: '2024-01-05T11:00:00Z',
                lat: 45.0,
                lng: 9.0,
                name: 'Duomo',
                placeId: 'ChIJ123',
                semanticType: 'CHURCH',
                editConfirmationStatus: 'CONFIRMED',
            },
            {
                type: 'activity' as const,
                startTime: '2024-01-10T11:00:00Z',
                endTime: '2024-01-10T13:00:00Z',
                activityType: 'WALKING',
                distanceMeters: 5000,
                startLocation: { lat: 45.0, lng: 9.0 },
                endLocation: { lat: 46.0, lng: 10.0 },
                path: [
                    { lat: 45.0, lng: 9.0, timestamp: '2024-01-10T11:00:00Z' },
                    { lat: 45.5, lng: 9.5, timestamp: '2024-01-10T12:00:00Z' },
                    { lat: 46.0, lng: 10.0, timestamp: '2024-01-10T13:00:00Z' },
                ],
            },
        ],
    };
}

// ---------------------------------------------------------------------------
// simplifyDataset
// ---------------------------------------------------------------------------

describe('simplifyDataset', () => {
    it('strips extra fields from points', () => {
        const ds = makeDataset();
        const result = simplifyDataset(ds);
        const p = result.points[0];

        expect(p.lat).toBe(45.0);
        expect(p.lng).toBe(9.0);
        expect(p.timestamp).toBe('2024-01-05T10:00:00Z');
        expect(p.velocity).toBe(1.2);
        expect(p.heading).toBe(90);
        expect(p.activityType).toBe('WALKING');
        // These should be absent (undefined)
        expect(p.accuracy).toBeUndefined();
        expect(p.altitude).toBeUndefined();
        expect(p.source).toBeUndefined();
        expect(p.activityConfidence).toBeUndefined();
    });

    it('simplifes visits to core fields', () => {
        const ds = makeDataset();
        const result = simplifyDataset(ds);
        const visit = result.timeline[0];
        expect(visit.type).toBe('visit');
        if (visit.type === 'visit') {
            expect(visit.name).toBe('Duomo');
            expect(visit.placeId).toBe('ChIJ123');
            // extra fields stripped
            expect((visit as any).semanticType).toBeUndefined();
            expect((visit as any).editConfirmationStatus).toBeUndefined();
        }
    });

    it('simplifies activity path to lat/lng only', () => {
        const ds = makeDataset();
        const result = simplifyDataset(ds);
        const act = result.timeline[1];
        if (act.type === 'activity') {
            expect(act.path).toHaveLength(3);
            expect(act.path[0]).toEqual({ lat: 45.0, lng: 9.0 });
            expect((act.path[0] as any).timestamp).toBeUndefined();
        }
    });

    it('does not mutate the original', () => {
        const ds = makeDataset();
        simplifyDataset(ds);
        expect(ds.points[0].accuracy).toBe(15);
    });

    it('preserves source and dateRange', () => {
        const ds = makeDataset();
        const result = simplifyDataset(ds);
        expect(result.source).toBe('timeline-standard');
        expect(result.dateRange).toEqual(ds.dateRange);
    });
});

// ---------------------------------------------------------------------------
// timelineToPoints
// ---------------------------------------------------------------------------

describe('timelineToPoints', () => {
    it('converts visits to single points with STATIONARY type', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);

        const stationaryPts = result.points.filter(
            (p) => p.activityType === 'STATIONARY',
        );
        expect(stationaryPts).toHaveLength(1);
        expect(stationaryPts[0].lat).toBe(45.0);
        expect(stationaryPts[0].lng).toBe(9.0);
        expect(stationaryPts[0].timestamp).toBe('2024-01-05T09:00:00Z');
    });

    it('converts activity path points to LocationPoint[]', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);

        const walkingPts = result.points.filter(
            (p) =>
                p.activityType === 'WALKING' &&
                p.timestamp !== '2024-01-05T10:00:00Z', // exclude the original point
        );
        expect(walkingPts).toHaveLength(3); // 3 path waypoints
    });

    it('preserves existing points', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);

        // Original 1 point + 1 visit + 3 path points = 5
        expect(result.points).toHaveLength(5);
    });

    it('sorts all points by timestamp', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);

        for (let i = 1; i < result.points.length; i++) {
            expect(
                new Date(result.points[i].timestamp).getTime(),
            ).toBeGreaterThanOrEqual(
                new Date(result.points[i - 1].timestamp).getTime(),
            );
        }
    });

    it('keeps existing timeline intact', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);
        expect(result.timeline).toEqual(ds.timeline);
    });

    it('updates dateRange to cover all points', () => {
        const ds = makeDataset();
        const result = timelineToPoints(ds);
        expect(result.dateRange.min).toBe('2024-01-05T09:00:00Z');
        expect(result.dateRange.max).toBe('2024-01-10T13:00:00Z');
    });
});

// ---------------------------------------------------------------------------
// recordsToTimeline
// ---------------------------------------------------------------------------

describe('recordsToTimeline', () => {
    function record(minute: number, lat: number) {
        return {
            timestamp: new Date(Date.UTC(2024, 0, 1, 10, minute)).toISOString(),
            latitudeE7: Math.round(lat * 1e7),
            longitudeE7: 90_000_000,
        };
    }

    it('connects two visits with the timestamped path between them', () => {
        const locations = [
            record(0, 45),
            record(5, 45.0001),
            record(6, 45.006),
            record(7, 45.004),
            record(15, 45.004),
        ];
        const ds = parseRecords({ locations: [...locations].reverse() });
        const original = structuredClone(ds);
        const result = recordsToTimeline(ds);
        const times = locations.map(p => p.timestamp);

        expect(result.timeline).toMatchObject([
            { type: 'visit', startTime: times[0], endTime: times[1], lat: 45, lng: 9 },
            {
                type: 'activity',
                startTime: times[1],
                endTime: times[3],
                activityType: 'UNKNOWN',
                startLocation: { lat: 45.0001, lng: 9 },
                endLocation: { lat: 45.004, lng: 9 },
                path: [
                    { lat: 45.0001, lng: 9, timestamp: times[1] },
                    { lat: 45.006, lng: 9, timestamp: times[2] },
                    { lat: 45.004, lng: 9, timestamp: times[3] },
                ],
            },
            { type: 'visit', startTime: times[3], endTime: times[4], lat: 45.004, lng: 9 },
        ]);
        // The trip doubles back, so its length exceeds the straight-line distance.
        expect(computeSummary(result).totalDistanceMeters).toBeCloseTo(878.44, 1);
        expect(ds).toEqual(original);
        expect(result.points).toEqual(original.points);
        expect(result.dateRange).toEqual(original.dateRange);
        expect(result.source).toBe('records');
    });

    it('keeps a short pause inside a continuous trip and skips unusable fixes', () => {
        const ds = parseRecords({
            locations: [
                record(0, 0),
                record(1, 0.002),
                record(5, 0.002),
                record(6, 91),
                { ...record(7, 0), timestamp: '' },
                record(8, 0.004),
            ],
        });
        const { timeline } = recordsToTimeline(ds);
        expect(timeline).toMatchObject([{ type: 'activity', path: { length: 4 } }]);
    });

    it('measures the visit radius from the first fix even when each step is short', () => {
        const ds = parseRecords({
            locations: [record(0, 0), record(3, 0.0006), record(6, 0.0012)],
        });
        expect(recordsToTimeline(ds).timeline).toMatchObject([{ type: 'activity' }]);
    });

    it('does not infer travel or a prolonged stay across a gap in recording', () => {
        const ds = parseRecords({
            locations: [record(0, 0), record(5, 0), record(120, 0), record(122, 0.004)],
        });
        const { timeline } = recordsToTimeline(ds);
        expect(timeline).toMatchObject([
            { type: 'visit', endTime: ds.points[1].timestamp },
            { type: 'activity', startTime: ds.points[2].timestamp },
        ]);
    });

    it('does not duplicate or replace an existing timeline', () => {
        const ds = parseRecords({ locations: [record(0, 0), record(5, 0)] });
        ds.timeline = makeDataset().timeline;
        expect(recordsToTimeline(ds).timeline).toEqual(makeDataset().timeline);
    });

    it('needs elapsed time and movement to form a trip', () => {
        for (const locations of [
            [],
            [record(0, 0)],
            [record(0, 0), record(0, 1)],
            [record(0, 0), record(1, 0)],
        ]) {
            expect(recordsToTimeline(parseRecords({ locations })).timeline).toEqual([]);
        }
    });
});
