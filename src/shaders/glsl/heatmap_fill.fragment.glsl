uniform highp float u_intensity;

in highp vec2 v_coord;
in highp float v_length;
in highp float v_side;

#pragma maplibre: define highp float weight

#define PI 3.141592653589793

// The mass of a unit Gaussian centred on the fragment that lies beyond a line `h` sigma away, between
// the perpendicular to the line and the ray to the point `t` sigma along it: Owen's T function of h and
// |t| / h, signed as t is. It is the integral over the angle of the ray of exp(-h^2 / (2 cos^2)) / 2pi,
// taken here by 8-point Gauss-Legendre quadrature.
highp float wedge(highp float h, highp float t) {
    if (t == 0.0) return 0.0;
    highp float theta = atan(abs(t), h);
    const highp float x[4] = float[4](0.1834346424956498, 0.5255324099163290, 0.7966664774136267, 0.9602898564975363);
    const highp float w[4] = float[4](0.3626837833783620, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763);
    highp float sum = 0.0;
    for (int i = 0; i < 4; i++) {
        highp float a = 0.5 * theta * (1.0 - x[i]);
        highp float b = 0.5 * theta * (1.0 + x[i]);
        highp float ha = h / cos(a);
        highp float hb = h / cos(b);
        sum += w[i] * (exp(-0.5 * ha * ha) + exp(-0.5 * hb * hb));
    }
    return sign(t) * 0.5 * theta * sum / (2.0 * PI);
}

// A polygon's triangles add its whole weight. Each edge then takes away the part of the kernel that
// falls beyond it on the polygon's side, and adds the part that reaches past it on the other side:
// the mass beyond the edge between the rays from the fragment to its two ends. Where the polygons of
// neighbouring tiles meet, the edges along the tile boundary cancel.
void main() {
    #pragma maplibre: initialize highp float weight

    highp float density = weight * u_intensity;
    if (v_side != 0.0) {
        highp float beyond = wedge(v_coord.y, v_length - v_coord.x) - wedge(v_coord.y, -v_coord.x);
        density *= -v_side * beyond;
    }

    fragColor = vec4(density, 1.0, 1.0, 1.0);

#ifdef OVERDRAW_INSPECTOR
    fragColor = vec4(1.0);
#endif
}
