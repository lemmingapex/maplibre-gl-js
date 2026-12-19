uniform float u_extrude_scale;
uniform float u_intensity;
uniform float u_radius_max;

layout(location = 0) in vec4 a_segment;
in vec2 a_corner;

// Where the fragment lies from the edge, in units of sigma: along the edge from its start, and
// across it, away from the edge on the fragment's side.
out highp vec2 v_coord;
// The edge's length, in units of sigma.
out highp float v_length;
// 1 on the polygon's side of the edge, -1 on the other side, and 0 for the polygon's own triangles.
out highp float v_side;

#pragma maplibre: define highp float weight
#pragma maplibre: define mediump float radius

// Effective "0" in the kernel density texture, as in heatmap_point.vertex.glsl: an edge's quad reaches
// as far from the edge as its correction stays above it.
const highp float ZERO = 1.0 / 255.0 / 16.0;

// Polygons in the top and bottom rows of tiles come with special pole vertices, which the globe
// places at the pole and Mercator drops, as `projectTile(a_pos, a_pos)` does; on the globe the
// depth also clips what lies on the far side, since heatmaps draw without a depth test. A polygon's
// triangles and its edges' quads place a vertex they share with this same arithmetic, so that the
// rasterizer puts the edge in the same place for both.
vec4 project(vec2 pos, float elevation) {
#ifdef GLOBE
    return interpolateProjection(pos, projectToSphereOffset(pos, pos), elevation);
#else
    vec4 position = projectTileWithElevation(pos, elevation);
    if (pos.y < -32767.5 || pos.y > 32766.5) {
        position.z = -10000000.0;
    }
    return position;
#endif
}

void main(void) {
    #pragma maplibre: initialize highp float weight
    #pragma maplibre: initialize mediump float radius

    vec2 start = a_segment.xy;
    vec2 end = a_segment.zw;
    v_side = sign(a_corner.y);
    if (v_side == 0.0) {
        v_coord = vec2(0.0);
        v_length = 0.0;
        gl_Position = project(start, get_elevation(start));
        return;
    }

    // An edge along the top or bottom of the world bounds its polygon in Mercator, which drops the
    // triangles beyond it, but not on the globe, which draws them to the pole.
    bool poleEdge = a_corner.x > 2.5;
#ifdef GLOBE
    if (poleEdge) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }
#endif
    float corner = poleEdge ? a_corner.x - 4.0 : a_corner.x;

    // A corner on the edge sits exactly on its start or its end, with nothing added, so that it
    // lands where the polygon's triangles put the same vertex. Every corner takes the elevation of
    // the end it is placed from: an edge is often a short piece of a subdivided one, and its slope
    // carried out to the quad's reach would lift or sink the far corners by far more than the
    // terrain does.
    float sigma = clamp(radius, 1.0, u_radius_max) / 3.0 * u_extrude_scale * projectLineThickness((start.y + end.y) * 0.5);
    float reach = sqrt(max(-2.0 * log(ZERO / (weight * u_intensity)), 0.0)) * sigma;
    float len = length(end - start);
    vec2 dir = (end - start) / len;
    vec2 normal = vec2(-dir.y, dir.x) * v_side;

    vec2 base = corner < 0.5 ? start : end;
    float beyond = corner < -0.5 ? -reach : (corner > 1.5 ? reach : 0.0);
    float across = abs(a_corner.y) > 1.5 ? reach : 0.0;
    vec2 pos = base + dir * beyond + normal * across;

    v_coord = vec2((corner < 0.5 ? 0.0 : len) + beyond, across) / sigma;
    v_length = len / sigma;
    gl_Position = project(pos, get_elevation(base));
}
