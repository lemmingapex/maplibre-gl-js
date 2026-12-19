import {mat4} from 'gl-matrix';
import {
    Uniform1i,
    Uniform1f,
    UniformMatrix4f
} from '../uniform_binding.ts';
import {pixelsToTileUnits} from '../../source/pixels_to_tile_units.ts';
import {EXTENT} from '../../data/extent.ts';

import type {Context} from '../../webgl/context.ts';
import type {Tile} from '../../tile/tile.ts';
import type {UniformValues, UniformLocations} from '../uniform_binding.ts';
import type {Painter} from '../../render/painter.ts';
import type {HeatmapStyleLayer} from '../../style/style_layer/heatmap_style_layer.ts';

export type HeatmapPointUniformsType = {
    'u_extrude_scale': Uniform1f;
    'u_intensity': Uniform1f;
    'u_globe_extrude_scale': Uniform1f;
};

export type HeatmapTextureUniformsType = {
    'u_matrix': UniformMatrix4f;
    'u_image': Uniform1i;
    'u_color_ramp': Uniform1i;
    'u_opacity': Uniform1f;
};

export type HeatmapLineUniformsType = {
    'u_extrude_scale': Uniform1f;
    'u_intensity': Uniform1f;
};

export type HeatmapFillUniformsType = {
    'u_extrude_scale': Uniform1f;
    'u_intensity': Uniform1f;
    'u_radius_max': Uniform1f;
};

const heatmapPointUniforms = (context: Context, locations: UniformLocations): HeatmapPointUniformsType => ({
    'u_extrude_scale': new Uniform1f(context, locations.u_extrude_scale),
    'u_intensity': new Uniform1f(context, locations.u_intensity),
    'u_globe_extrude_scale': new Uniform1f(context, locations.u_globe_extrude_scale)
});

const heatmapTextureUniforms = (context: Context, locations: UniformLocations): HeatmapTextureUniformsType => ({
    'u_matrix': new UniformMatrix4f(context, locations.u_matrix),
    'u_image': new Uniform1i(context, locations.u_image),
    'u_color_ramp': new Uniform1i(context, locations.u_color_ramp),
    'u_opacity': new Uniform1f(context, locations.u_opacity)
});

const heatmapLineUniforms = (context: Context, locations: UniformLocations): HeatmapLineUniformsType => ({
    'u_extrude_scale': new Uniform1f(context, locations.u_extrude_scale),
    'u_intensity': new Uniform1f(context, locations.u_intensity)
});

const heatmapFillUniforms = (context: Context, locations: UniformLocations): HeatmapFillUniformsType => ({
    'u_extrude_scale': new Uniform1f(context, locations.u_extrude_scale),
    'u_intensity': new Uniform1f(context, locations.u_intensity),
    'u_radius_max': new Uniform1f(context, locations.u_radius_max)
});

const heatmapPointUniformValues = (tile: Tile, zoom: number, intensity: number, radiusCorrectionFactor: number): UniformValues<HeatmapPointUniformsType> => {
    const pixelRatio = pixelsToTileUnits(tile, 1, zoom);
    // See comment in circle_program.ts
    const globeExtrudeScale = pixelRatio / (EXTENT * Math.pow(2, tile.tileID.overscaledZ)) * 2.0 * Math.PI * radiusCorrectionFactor;
    return {
        'u_extrude_scale': pixelsToTileUnits(tile, 1, zoom),
        'u_intensity': intensity,
        'u_globe_extrude_scale': globeExtrudeScale
    };
};

const heatmapTextureUniformValues = (
    painter: Painter,
    layer: HeatmapStyleLayer,
    textureUnit: number,
    colorRampUnit: number
): UniformValues<HeatmapTextureUniformsType> => {
    const matrix = mat4.create();
    mat4.ortho(matrix, 0, painter.width, painter.height, 0, 0, 1);

    return {
        'u_matrix': matrix,
        'u_image': textureUnit,
        'u_color_ramp': colorRampUnit,
        'u_opacity': layer.paint.get('heatmap-opacity')
    };
};

/**
 * Returns the uniforms of a line's or a polygon's kernel. `extrudeScale` converts pixels to tile units, including
 * any correction the projection needs at the tile, so that lines and points share one kernel size.
 */
const heatmapLineUniformValues = (extrudeScale: number, intensity: number): UniformValues<HeatmapLineUniformsType> => ({
    'u_extrude_scale': extrudeScale,
    'u_intensity': intensity
});

/**
 * Returns the uniforms of a polygon's kernel, as `heatmapLineUniformValues` does for a line's, with
 * `radiusMax` the most pixels a polygon's radius is held to: a radius beyond the screen spreads its
 * weight over more than the screen shows, and a radius far beyond it, more than the shader can place.
 * A radius under 1 pixel is held at 1.
 */
const heatmapFillUniformValues = (extrudeScale: number, intensity: number, radiusMax: number): UniformValues<HeatmapFillUniformsType> => ({
    'u_extrude_scale': extrudeScale,
    'u_intensity': intensity,
    'u_radius_max': radiusMax
});

export {
    heatmapPointUniforms,
    heatmapTextureUniforms,
    heatmapLineUniforms,
    heatmapFillUniforms,
    heatmapPointUniformValues,
    heatmapTextureUniformValues,
    heatmapLineUniformValues,
    heatmapFillUniformValues
};
