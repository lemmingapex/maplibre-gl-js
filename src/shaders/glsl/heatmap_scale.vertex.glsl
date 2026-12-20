uniform highp float u_tile_units_per_pixel;

layout(location = 0) in vec2 a_pos;

out highp vec2 v_pos;
out highp float v_tile_units_per_pixel;

// Projects the tile's ground as heatmap_fill.vertex.glsl projects polygons, and carries its tile
// coordinates and how many tile units a pixel of ground is there, as the line kernel measures it.
void main() {
    v_pos = a_pos;
    v_tile_units_per_pixel = u_tile_units_per_pixel * projectLineThickness(clamp(a_pos.y, 0.0, 8192.0));

    float elevation = get_elevation(a_pos);
#ifdef GLOBE
    gl_Position = interpolateProjection(a_pos, projectToSphereOffset(a_pos, a_pos), elevation);
#else
    gl_Position = projectTileWithElevation(a_pos, elevation);
#endif
}
