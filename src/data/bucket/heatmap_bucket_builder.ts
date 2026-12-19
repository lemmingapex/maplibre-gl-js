import {classifyRings} from '@maplibre/maplibre-gl-style-spec';
import {CircleBucketBuilder} from './circle_bucket_builder.ts';
import {EXTENT} from '../extent.ts';
import {clipGeometry, clipLine} from '../../symbol/clip_line.ts';
import {subdividePolygon, subdivideVertexLine} from '../../render/subdivision.ts';
import {fillLargeMeshArrays} from '../../render/fill_large_mesh_arrays.ts';

import type Point from '@mapbox/point-geometry';
import type {HeatmapStyleLayer} from '../../style/style_layer/heatmap_style_layer.ts';
import type {BucketFeature, IndexedFeature, PopulateParameters} from '../bucket.ts';
import type {CanonicalTileID} from '../../tile/tile_id.ts';
import type {CircleGranularity, SubdivisionGranularitySetting} from '../../render/subdivision_granularity_settings.ts';
import type {HeatmapBucket} from './heatmap_bucket.ts';

const EARCUT_MAX_RINGS = 500;

/**
 * The fewest cells per tile side that lines and polygons are subdivided into. Their shaders place
 * each vertex at the terrain's elevation, so a shape follows the ground only as closely as its
 * vertices are spaced; without terrain the extra vertices change nothing.
 */
const MIN_SHAPE_GRANULARITY = 16;

/** Vector tile geometry types, as `feature.type` holds them. */
const LINE_STRING = 2;
const POLYGON = 3;

/**
 * Returns the part of a polygon ring inside the tile, as a closed ring, or an empty ring when none
 * of it is inside. Every vertex of the result lies inside the tile, where the terrain under it is
 * known, so a polygon can be drawn at its elevation.
 */
function clipRingToTile(ring: Point[]): Point[] {
    const clipped = clipGeometry([ring], 3, 0, 0, EXTENT, EXTENT)[0] ?? [];
    return clipped.map(p => p.round());
}

/** Returns `ring` ending at its first point, so that drawn as a line it goes all the way round. */
function closeRing(ring: Point[]): Point[] {
    if (ring.length < 2 || ring[0].equals(ring[ring.length - 1])) return ring;
    return [...ring, ring[0]];
}

/** The highest a tile coordinate gets short of the special pole vertices of the globe's top and bottom rows of tiles. */
const MAX_TILE_COORDINATE = 32766;

/**
 * The corners of the quad on one side of a polygon's edge, as `a_corner` gives them with `y` on the
 * polygon's side: the edge's start and end (x 0 and 1) and the line through them reaching past each
 * end (x -1 and 2), at y 1, and the far corners of the quad, at y 2.
 */
const EDGE_CORNERS: ReadonlyArray<readonly [number, number]> = [[-1, 1], [0, 1], [1, 1], [2, 1], [-1, 2], [2, 2]];

/**
 * The triangles of the quad on one side of an edge, as indices into `EDGE_CORNERS`. The edge itself
 * is a side of one of them, as it is of one of the polygon's own triangles, so that the rasterizer
 * gives each fragment on it to exactly one of the polygon and the quad on the far side.
 */
const EDGE_TRIANGLES: ReadonlyArray<readonly [number, number, number]> = [[0, 1, 4], [1, 2, 4], [2, 5, 4], [2, 3, 5]];

/** Returns twice the signed area of the triangle of the vertices `a`, `b` and `c` of `vertices`. */
function cross(vertices: number[], a: number, b: number, c: number): number {
    const ax = vertices[2 * a], ay = vertices[2 * a + 1];
    return (vertices[2 * b] - ax) * (vertices[2 * c + 1] - ay) - (vertices[2 * b + 1] - ay) * (vertices[2 * c] - ax);
}

/** Whether vertex `i` of `vertices` is one of the globe's special pole vertices. */
function isPoleVertex(vertices: number[], i: number): boolean {
    return Math.abs(vertices[2 * i + 1]) > MAX_TILE_COORDINATE;
}

/**
 * Returns the edges of a triangulated polygon that bound it, those that belong to one triangle only,
 * as the indices of their two ends in the order that puts the polygon on the left. Triangles without
 * area are left out: an edge that one of them closes bounds the polygon, and where several collinear
 * edges stand for one, they bound it from both sides and cancel. So are the triangles that reach the
 * globe's pole vertices, which Mercator drops, so the edge they share with the rest bounds it there.
 */
function boundaryEdges(vertices: number[], triangles: number[]): Array<[number, number]> {
    const count = vertices.length / 2;
    const edges = new Map<number, [number, number] | null>();
    for (let i = 0; i < triangles.length; i += 3) {
        const [a, b, c] = [triangles[i], triangles[i + 1], triangles[i + 2]];
        if (cross(vertices, a, b, c) === 0) continue;
        if (isPoleVertex(vertices, a) || isPoleVertex(vertices, b) || isPoleVertex(vertices, c)) continue;
        for (const [p, q, r] of [[a, b, c], [b, c, a], [c, a, b]]) {
            const key = Math.min(p, q) * count + Math.max(p, q);
            edges.set(key, edges.has(key) ? null : (cross(vertices, p, q, r) > 0 ? [p, q] : [q, p]));
        }
    }
    return [...edges.values()].filter(edge => edge !== null);
}

/**
 * @internal
 * Builds a {@link HeatmapBucket} on the worker: points as `CircleBucketBuilder` builds them, and
 * lines and polygons as `heatmap-geometry-mode` asks.
 */
export class HeatmapBucketBuilder extends CircleBucketBuilder<HeatmapStyleLayer> {
    private readonly heatmapBucket: HeatmapBucket;

    /** The subdivision settings of the `populate` call in progress; not kept once it returns. */
    private subdivisionGranularity: SubdivisionGranularitySetting | undefined;

    constructor(bucket: HeatmapBucket) {
        super(bucket);
        this.heatmapBucket = bucket;
    }

    populate(features: IndexedFeature[], options: PopulateParameters, canonical: CanonicalTileID): void {
        this.subdivisionGranularity = options.subdivisionGranularity;
        super.populate(features, options, canonical);
        this.subdivisionGranularity = undefined;
    }

    build(): HeatmapBucket {
        return this.heatmapBucket;
    }

    addFeature(feature: BucketFeature, geometry: Point[][], index: number, canonical: CanonicalTileID, granularity: CircleGranularity = 1): void {
        const layer = this.heatmapBucket.layers[0];
        if (layer.isFillingPolygons() && feature.type === POLYGON) {
            this.addPolygonFeature(feature, geometry, index, canonical);
        } else if (layer.isSpreadingLines() && feature.type === POLYGON) {
            this.addLineFeature(feature, geometry.map(closeRing), index, canonical);
        } else if (layer.isSpreadingLines() && feature.type === LINE_STRING) {
            this.addLineFeature(feature, geometry, index, canonical);
        } else {
            super.addFeature(feature, geometry, index, canonical, granularity);
        }
    }

    /**
     * Adds one quad per segment of each line, clipped to the tile and subdivided so that it follows
     * the globe. Joins need no geometry of their own: the kernel integrated along a polyline is the sum
     * of its integrals along the segments.
     */
    addLineFeature(feature: BucketFeature, geometry: Point[][], index: number, canonical: CanonicalTileID): void {
        const granularity = Math.max(this.subdivisionGranularity?.line.getGranularityForZoomLevel(canonical.z) ?? 1, MIN_SHAPE_GRANULARITY);
        // A segment along the tile's right or bottom edge is left out: the tile beside it holds the
        // same segment on its left or top edge, so it is drawn once rather than by both tiles.
        const subdivided = geometry.map(line => subdivideVertexLine(line, granularity));
        for (const points of clipLine(subdivided, 0, 0, EXTENT, EXTENT)) {
            for (let i = 0; i < points.length - 1; i++) {
                this.addLineSegment(points[i], points[i + 1]);
            }
        }
        this.heatmapBucket.lines.programConfigurations.populatePaintArrays(this.heatmapBucket.lines.layoutVertexArray.length, feature, index, {imagePositions: {}, canonical});
    }

    addLineSegment(a: Point, b: Point): void {
        const x0 = Math.round(a.x), y0 = Math.round(a.y), x1 = Math.round(b.x), y1 = Math.round(b.y);
        if (x0 === x1 && y0 === y1) return;

        const {layoutVertexArray, indexArray, segments} = this.heatmapBucket.lines;
        const segment = segments.prepareSegment(4, layoutVertexArray, indexArray);
        const first = segment.vertexLength;
        layoutVertexArray.emplaceBack(x0, y0, x1, y1, 0, -1);
        layoutVertexArray.emplaceBack(x0, y0, x1, y1, 0, 1);
        layoutVertexArray.emplaceBack(x0, y0, x1, y1, 1, -1);
        layoutVertexArray.emplaceBack(x0, y0, x1, y1, 1, 1);
        indexArray.emplaceBack(first, first + 1, first + 2);
        indexArray.emplaceBack(first + 1, first + 3, first + 2);
        segment.vertexLength += 4;
        segment.primitiveLength += 2;
    }

    /**
     * Triangulates the part of each polygon inside the tile, subdivided to follow the globe and the
     * terrain, and adds the quads on both sides of each edge that bounds it. Edges along the tile's
     * sides are kept: the neighbouring tile's part of the polygon has the same edge facing the other
     * way, and the two cancel.
     */
    addPolygonFeature(feature: BucketFeature, geometry: Point[][], index: number, canonical: CanonicalTileID): void {
        const granularity = Math.max(this.subdivisionGranularity?.fill.getGranularityForZoomLevel(canonical.z) ?? 1, MIN_SHAPE_GRANULARITY);
        const {layoutVertexArray: vertexArray, indexArray, segments} = this.heatmapBucket.fills;
        for (const polygon of classifyRings(geometry, EARCUT_MAX_RINGS)) {
            const outer = clipRingToTile(polygon[0]);
            if (outer.length < 4) continue;
            const holes = polygon.slice(1).map(clipRingToTile).filter(ring => ring.length >= 4);
            const {verticesFlattened: vertices, indicesTriangles: triangles} = subdividePolygon([outer, ...holes], canonical, granularity, false);
            fillLargeMeshArrays(
                (x, y) => vertexArray.emplaceBack(x, y, x, y, 0, 0),
                segments,
                vertexArray,
                indexArray,
                vertices,
                triangles
            );
            const hasPole = vertices.some((_, i) => i % 2 === 1 && Math.abs(vertices[i]) > MAX_TILE_COORDINATE);
            for (const [a, b] of boundaryEdges(vertices, triangles)) {
                const [ax, ay, bx, by] = [vertices[2 * a], vertices[2 * a + 1], vertices[2 * b], vertices[2 * b + 1]];
                const alongWorldEdge = hasPole && ay === by && (ay === 0 || ay === EXTENT);
                this.addPolygonEdge(ax, ay, bx, by, alongWorldEdge);
            }
        }
        this.heatmapBucket.fills.programConfigurations.populatePaintArrays(vertexArray.length, feature, index, {imagePositions: {}, canonical});
    }

    /**
     * Adds a quad on each side of the edge from (ax, ay) to (bx, by), which has the polygon on its
     * left. An edge along the top or bottom of the world, where `alongWorldEdge`, is marked by 4 added
     * to its corners' x, for the shader to drop it on the globe, which draws the polygon on to the pole.
     */
    addPolygonEdge(ax: number, ay: number, bx: number, by: number, alongWorldEdge: boolean): void {
        const mark = alongWorldEdge ? 4 : 0;
        const {layoutVertexArray, indexArray, segments} = this.heatmapBucket.fills;
        const segment = segments.prepareSegment(2 * EDGE_CORNERS.length, layoutVertexArray, indexArray);
        for (const side of [1, -1]) {
            const first = segment.vertexLength;
            for (const [x, y] of EDGE_CORNERS) {
                layoutVertexArray.emplaceBack(ax, ay, bx, by, x + mark, y * side);
            }
            for (const [i, j, k] of EDGE_TRIANGLES) {
                indexArray.emplaceBack(first + i, first + j, first + k);
            }
            segment.vertexLength += EDGE_CORNERS.length;
            segment.primitiveLength += EDGE_TRIANGLES.length;
        }
    }
}
