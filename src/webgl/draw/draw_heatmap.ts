import {Color} from '@maplibre/maplibre-gl-style-spec';
import {DepthMode} from '../depth_mode.ts';
import {StencilMode} from '../stencil_mode.ts';
import {ColorMode} from '../color_mode.ts';
import {CullFaceMode} from '../cull_face_mode.ts';
import {
    heatmapPointUniformValues,
    heatmapTextureUniformValues,
    heatmapLineUniformValues,
    heatmapFillUniformValues
} from '../program/heatmap_program.ts';
import {HEATMAP_FULL_RENDER_FBO_KEY} from '../../style/style_layer/heatmap_style_layer.ts';
import {getCameraMath} from '../../camera/camera_math_factory.ts';
import {pixelsToTileUnits} from '../../source/pixels_to_tile_units.ts';

import type {Texture} from '../texture.ts';
import type {FrameRenderContext} from '../../render/frame_render_context.ts';
import type {Context} from '../context.ts';
import type {Framebuffer} from '../framebuffer.ts';
import type {Tile} from '../../tile/tile.ts';
import type {Painter} from '../../render/painter.ts';
import type {TileManager} from '../../tile/tile_manager.ts';
import type {HeatmapStyleLayer} from '../../style/style_layer/heatmap_style_layer.ts';
import type {HeatmapBucket} from '../../data/bucket/heatmap_bucket.ts';
import type {OverscaledTileID} from '../../tile/tile_id.ts';

/** How many times smaller than the screen the density texture is with `heatmap-geometry-mode: point`. */
const POINT_DENSITY_SCALE = 4;

/**
 * How many times smaller than the screen the density texture is with `heatmap-geometry-mode: line`
 * or `polygon`: finer than with `point`, so that lines and polygon edges stay sharp when the radius
 * is small.
 */
const LINE_DENSITY_SCALE = 2;

export function drawHeatmap(painter: Painter, tileManager: TileManager, layer: HeatmapStyleLayer, tileIDs: OverscaledTileID[], frameRenderContext: FrameRenderContext): void {
    if (layer.paint.get('heatmap-opacity') === 0) {
        return;
    }
    const context = frameRenderContext.context;

    if (frameRenderContext.terrain && !layer.isSpreadingLines()) {
        for (const coord of tileIDs) {
            const tile = tileManager.getTile(coord);
            // Skip tiles that have uncovered parents to avoid flickering; we don't need
            // to use complex tile masking here because the change between zoom levels is subtle,
            // so it's fine to simply render the parent until all its 4 children are loaded
            if (tileManager.hasRenderableParent(coord)) continue;
            if (frameRenderContext.currentPass === 'offscreen') {
                prepareHeatmapTerrain(tile, layer, coord, frameRenderContext);
            } else if (frameRenderContext.currentPass === 'translucent') {
                renderHeatmapTerrain(painter, layer, coord, frameRenderContext);
            }
        }
        context.viewport.set([0, 0, painter.width, painter.height]);
    } else {
        if (frameRenderContext.currentPass === 'offscreen') {
            prepareHeatmapFlat(painter, tileManager, layer, tileIDs, frameRenderContext);
        } else if (frameRenderContext.currentPass === 'translucent') {
            renderHeatmapFlat(painter, layer, frameRenderContext);
        }

    }
}

/** Additive blending, which is what turns overlapping kernels into a density. */
function additiveColorMode(context: Context): ColorMode {
    const gl = context.gl;
    return new ColorMode([gl.ONE, gl.ONE], Color.transparent, [true, true, true, true]);
}

/**
 * Returns the tiles to draw and their buckets, leaving out tiles that have a renderable parent:
 * the parent is drawn until all its children are loaded, so nothing is counted twice.
 */
function bucketsToDraw(tileManager: TileManager, layer: HeatmapStyleLayer, coords: OverscaledTileID[]): Array<{coord: OverscaledTileID; tile: Tile; bucket: HeatmapBucket}> {
    const result = [];
    for (const coord of coords) {
        if (tileManager.hasRenderableParent(coord)) continue;
        const tile = tileManager.getTile(coord);
        const bucket = tile.getBucket(layer) as HeatmapBucket;
        if (bucket) result.push({coord, tile, bucket});
    }
    return result;
}

function prepareHeatmapFlat(painter: Painter, tileManager: TileManager, layer: HeatmapStyleLayer, coords: OverscaledTileID[], frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;

    if (layer.isSpreadingLines()) {
        prepareLinesAndPolygonsFlat(painter, tileManager, layer, coords, frameRenderContext);
        context.viewport.set([0, 0, painter.width, painter.height]);
        return;
    }

    bindFramebuffer(context, painter, layer);
    context.clear({color: Color.transparent});
    drawPointKernelsFlat(tileManager, layer, coords, frameRenderContext);

    context.viewport.set([0, 0, painter.width, painter.height]);
}

/** Draws each point (or each vertex, with `heatmap-geometry-mode: point`) as a kernel into the bound density texture. */
function drawPointKernelsFlat(tileManager: TileManager, layer: HeatmapStyleLayer, coords: OverscaledTileID[], frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;
    const projectedCamera = frameRenderContext.projectedCamera;

    // Allow kernels to be drawn across boundaries, so that
    // large kernels are not clipped to tiles
    const stencilMode = StencilMode.disabled;
    const colorMode = additiveColorMode(context);

    for (const coord of coords) {

        // Skip tiles that have uncovered parents to avoid flickering; we don't need
        // to use complex tile masking here because the change between zoom levels is subtle,
        // so it's fine to simply render the parent until all its 4 children are loaded
        if (tileManager.hasRenderableParent(coord)) continue;

        const tile = tileManager.getTile(coord);
        const bucket: HeatmapBucket = (tile.getBucket(layer) as any);
        if (!bucket) continue;

        const programConfiguration = bucket.programConfigurations.get(layer.id);
        const program = frameRenderContext.useProgram('heatmapPoint', programConfiguration);

        const projectionData = frameRenderContext.getProjectionDataForTile(coord, {applyTerrainMatrix: false});

        const radiusCorrectionFactor = getCameraMath(projectedCamera).getCircleRadiusCorrection(projectedCamera);

        program.draw(context, gl.TRIANGLES, DepthMode.disabled, stencilMode, colorMode, CullFaceMode.backCCW,
            heatmapPointUniformValues(tile, projectedCamera.zoom, layer.paint.get('heatmap-intensity'), radiusCorrectionFactor),
            frameRenderContext.getTerrainDataForTile(coord), projectionData,
            layer.id, bucket.layoutVertexBuffer, bucket.indexBuffer,
            bucket.segments, layer.paint, projectedCamera.zoom,
            programConfiguration);
    }
}

/**
 * Builds the density texture of a layer with `heatmap-geometry-mode: line` or `polygon`: polygons
 * (with `polygon`), lines (and, with `line`, polygon outlines) and points, each straight into it.
 *
 * The texture is an image of the screen, with or without terrain: every vertex is projected at its
 * elevation, so lines and polygons that cross tiles land where the terrain puts them.
 */
function prepareLinesAndPolygonsFlat(painter: Painter, tileManager: TileManager, layer: HeatmapStyleLayer, coords: OverscaledTileID[], frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const width = Math.ceil(painter.width / LINE_DENSITY_SCALE);
    const height = Math.ceil(painter.height / LINE_DENSITY_SCALE);
    const density = layerFramebuffer(context, layer, HEATMAP_FULL_RENDER_FBO_KEY, width, height);
    useFramebuffer(context, density);
    context.clear({color: Color.transparent});

    const buckets = bucketsToDraw(tileManager, layer, coords);
    drawPolygonKernels(layer, buckets, Math.max(painter.width, painter.height) / frameRenderContext.data.pixelRatio, frameRenderContext);
    drawLineKernels(layer, buckets, frameRenderContext);
    drawPointKernelsFlat(tileManager, layer, coords, frameRenderContext);
}

/**
 * Draws each line segment's kernel into the bound density texture. On the globe the shader scales
 * each segment by its own latitude, so the scale passed here carries only the camera's part.
 */
function drawLineKernels(layer: HeatmapStyleLayer, buckets: ReturnType<typeof bucketsToDraw>, frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;
    const projectedCamera = frameRenderContext.projectedCamera;
    const intensity = layer.paint.get('heatmap-intensity');
    const colorMode = additiveColorMode(context);

    for (const {coord, tile, bucket} of buckets) {
        if (!bucket.lines.segments.get().length) continue;

        const programConfiguration = bucket.lines.programConfigurations.get(layer.id);
        frameRenderContext.useProgram('heatmapLine', programConfiguration).draw(context, gl.TRIANGLES,
            DepthMode.disabled, StencilMode.disabled, colorMode, CullFaceMode.disabled,
            heatmapLineUniformValues(shapeExtrudeScale(tile, frameRenderContext), intensity),
            frameRenderContext.getTerrainDataForTile(coord), frameRenderContext.getProjectionDataForTile(coord, {applyTerrainMatrix: false}),
            layer.id, bucket.lines.layoutVertexBuffer, bucket.lines.indexBuffer, bucket.lines.segments,
            layer.paint, projectedCamera.zoom, programConfiguration);
    }
}

/**
 * Draws each polygon into the bound density texture: its triangles at its whole weight, and the
 * quads along its edges that spread that weight by the kernel. A polygon's radius is held to the
 * longer side of the screen, `radiusMax` pixels.
 */
function drawPolygonKernels(layer: HeatmapStyleLayer, buckets: ReturnType<typeof bucketsToDraw>, radiusMax: number, frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;
    const projectedCamera = frameRenderContext.projectedCamera;
    const intensity = layer.paint.get('heatmap-intensity');
    const colorMode = additiveColorMode(context);

    for (const {coord, tile, bucket} of buckets) {
        if (!bucket.fills.segments.get().length) continue;

        const programConfiguration = bucket.fills.programConfigurations.get(layer.id);
        frameRenderContext.useProgram('heatmapFill', programConfiguration).draw(context, gl.TRIANGLES,
            DepthMode.disabled, StencilMode.disabled, colorMode, CullFaceMode.disabled,
            heatmapFillUniformValues(shapeExtrudeScale(tile, frameRenderContext), intensity, radiusMax),
            frameRenderContext.getTerrainDataForTile(coord), frameRenderContext.getProjectionDataForTile(coord, {applyTerrainMatrix: false}),
            layer.id, bucket.fills.layoutVertexBuffer, bucket.fills.indexBuffer, bucket.fills.segments,
            layer.paint, projectedCamera.zoom, programConfiguration);
    }
}

/**
 * Returns how many tile units of `tile` a pixel spans, for the kernels of lines and polygons. On the
 * globe their shaders scale it by each shape's own latitude, so this carries only the camera's part.
 */
function shapeExtrudeScale(tile: Tile, frameRenderContext: FrameRenderContext): number {
    const projectedCamera = frameRenderContext.projectedCamera;
    return pixelsToTileUnits(tile, 1, projectedCamera.zoom) / getCameraMath(projectedCamera).getPixelScale(projectedCamera);
}

function renderHeatmapFlat(painter: Painter, layer: HeatmapStyleLayer, frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;

    context.setColorMode(frameRenderContext.colorModeForRenderPass());

    // Here we bind two different textures from which we'll sample in drawing
    // heatmaps: the kernel texture, prepared in the offscreen pass, and a
    // color ramp texture.
    const fbo = layer.heatmapFbos.get(HEATMAP_FULL_RENDER_FBO_KEY);
    if (!fbo) return;
    context.activeTexture.set(gl.TEXTURE0);
    fbo.bindColorTexture();

    context.activeTexture.set(gl.TEXTURE1);
    const colorRampTexture = getColorRampTexture(context, layer);
    colorRampTexture.bind('linear', 'clamp-to-edge');

    frameRenderContext.useProgram('heatmapTexture').draw(context, gl.TRIANGLES,
        DepthMode.disabled, StencilMode.disabled, frameRenderContext.colorModeForRenderPass(), CullFaceMode.disabled,
        heatmapTextureUniformValues(painter, layer, 0, 1), null, null,
        layer.id, painter.viewportBuffer, painter.quadTriangleIndexBuffer,
        painter.viewportSegments, layer.paint, frameRenderContext.projectedCamera.zoom);
}

function prepareHeatmapTerrain(tile: Tile, layer: HeatmapStyleLayer, coord: OverscaledTileID, frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;

    const stencilMode = StencilMode.disabled;
    // Turn on additive blending for kernels, which is a key aspect of kernel density estimation formula
    const colorMode = new ColorMode([gl.ONE, gl.ONE], Color.transparent, [true, true, true, true]);

    const bucket: HeatmapBucket = (tile.getBucket(layer) as any);
    if (!bucket) return;

    const tileKey = coord.key;
    let fbo = layer.heatmapFbos.get(tileKey);
    if (!fbo) {
        fbo = createHeatmapFbo(context, tile.tileSize, tile.tileSize);
        layer.heatmapFbos.set(tileKey, fbo);
    }

    context.bindFramebuffer.set(fbo.framebuffer);
    context.viewport.set([0, 0, tile.tileSize, tile.tileSize]);

    context.clear({color: Color.transparent});

    const programConfiguration = bucket.programConfigurations.get(layer.id);
    const program = frameRenderContext.useProgram('heatmapPoint', programConfiguration, !frameRenderContext.data.isRenderingGlobe);

    const projectionData = frameRenderContext.getProjectionDataForTile(tile.tileID);

    const terrainData = frameRenderContext.getTerrainDataForTile(coord);
    program.draw(context, gl.TRIANGLES, DepthMode.disabled, stencilMode, colorMode, CullFaceMode.disabled,
        heatmapPointUniformValues(tile, frameRenderContext.projectedCamera.zoom, layer.paint.get('heatmap-intensity'), 1.0), terrainData, projectionData,
        layer.id, bucket.layoutVertexBuffer, bucket.indexBuffer,
        bucket.segments, layer.paint, frameRenderContext.projectedCamera.zoom,
        programConfiguration);
}

function renderHeatmapTerrain(painter: Painter, layer: HeatmapStyleLayer, coord: OverscaledTileID, frameRenderContext: FrameRenderContext) {
    const context = frameRenderContext.context;
    const gl = context.gl;
    const projectedCamera = frameRenderContext.projectedCamera;

    context.setColorMode(frameRenderContext.colorModeForRenderPass());

    const colorRampTexture = getColorRampTexture(context, layer);

    // Here we bind two different textures from which we'll sample in drawing
    // heatmaps: the kernel texture, prepared in the offscreen pass, and a
    // color ramp texture.
    const tileKey = coord.key;
    const fbo = layer.heatmapFbos.get(tileKey);
    if (!fbo) return;

    context.activeTexture.set(gl.TEXTURE0);
    fbo.bindColorTexture();

    context.activeTexture.set(gl.TEXTURE1);
    colorRampTexture.bind('linear', 'clamp-to-edge');

    const projectionData = frameRenderContext.getProjectionDataForTile(coord, {applyTerrainMatrix: frameRenderContext.data.isRenderingGlobe});

    frameRenderContext.useProgram('heatmapTexture').draw(context, gl.TRIANGLES,
        DepthMode.disabled, StencilMode.disabled, frameRenderContext.colorModeForRenderPass(), CullFaceMode.disabled,
        heatmapTextureUniformValues(painter, layer, 0, 1), null, projectionData,
        layer.id, painter.rasterBoundsBuffer, painter.quadTriangleIndexBuffer,
        painter.rasterBoundsSegments, layer.paint, projectedCamera.zoom);

    // destroy the FBO after rendering
    fbo.destroy();
    layer.heatmapFbos.delete(tileKey);
}

function bindFramebuffer(context: Context, painter: Painter, layer: HeatmapStyleLayer) {
    const gl = context.gl;
    context.activeTexture.set(gl.TEXTURE1);

    // Use a 4x downscaled screen texture for better performance
    const width = painter.width / POINT_DENSITY_SCALE;
    const height = painter.height / POINT_DENSITY_SCALE;
    context.viewport.set([0, 0, width, height]);

    let fbo = layer.heatmapFbos.get(HEATMAP_FULL_RENDER_FBO_KEY);

    if (fbo && (fbo.width !== width || fbo.height !== height)) {
        fbo.destroy();
        fbo = undefined;
    }

    if (!fbo) {
        fbo = createHeatmapFbo(context, width, height);
        layer.heatmapFbos.set(HEATMAP_FULL_RENDER_FBO_KEY, fbo);
    } else {
        fbo.bindColorTexture();
        context.bindFramebuffer.set(fbo.framebuffer);
    }
}

/** Returns the layer's framebuffer under `key`, creating it, or replacing one of another size. */
function layerFramebuffer(context: Context, layer: HeatmapStyleLayer, key: string, width: number, height: number): Framebuffer {
    let fbo = layer.heatmapFbos.get(key);
    if (fbo?.width === width && fbo.height === height) return fbo;

    fbo?.destroy();
    fbo = createHeatmapFbo(context, width, height);
    layer.heatmapFbos.set(key, fbo);
    return fbo;
}

function useFramebuffer(context: Context, fbo: Framebuffer) {
    context.bindFramebuffer.set(fbo.framebuffer);
    context.viewport.set([0, 0, fbo.width, fbo.height]);
}

function createHeatmapFbo(context: Context, width: number, height: number): Framebuffer {
    const fbo = context.createFramebuffer(width, height, false, false);
    fbo.createColorAttachment('rgba16float', 'linear');
    return fbo;
}

function getColorRampTexture(context: Context, layer: HeatmapStyleLayer): Texture {
    layer.colorRampTexture ||= context.createTexture(layer.colorRamp, 'rgba');
    return layer.colorRampTexture;
}
