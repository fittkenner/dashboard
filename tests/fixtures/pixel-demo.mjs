// A small pixelfx video program, the kind Claude writes: a soda can, its tab, and the pressure inside
export default function video(px) {
  const { PAL, hex, ease, seg, lerp } = px;
  const can = (p, cx, cy, h, open) => {
    const metal = PAL.metal.map(hex), red = PAL.blood.map(hex);
    p.rect(cx - 40, cy - h / 2, 80, h, red[3]);                       // body
    p.rect(cx - 40, cy - h / 2, 14, h, red[4]); p.rect(cx + 28, cy - h / 2, 12, h, red[2]);   // light from the left
    p.ellipse(cx, cy - h / 2, 40, 10, metal[5]); p.ellipse(cx, cy - h / 2, 32, 7, metal[3]);  // lid
    p.ellipse(cx, cy + h / 2, 40, 10, metal[2]);
    p.text("FIZZ", cx, cy - 10, hex("#fff8d6"), { font: "big", scale: 3, align: "center", shadow: red[1] });
    p.rect(cx - 8 + (open ? 6 : 0), cy - h / 2 - 4 - (open ? 6 : 0), 16, 6, metal[6]);          // the tab
  };
  return {
    size: 360, fps: 24, bg: "sky",
    scenes: [
      { draw(p, t, s) { const y = lerp(700, 330, ease.outBack(seg(t, 0, 0.8))); can(p, 180, y, 190, false); },
        fx: [{ id: "pickups/collect-burst", at: 0.8, x: 180, y: 230 }] },
      { bg: "dark",
        draw(p, t) { can(p, 180, 330, 190, t > 0.6); },
        fx: [{ id: "water/bubbles", at: 0.6, x: 180, y: 240 }, { id: "explosions/cartoon-pow", at: 0.6, x: 180, y: 220 }] },
    ],
  };
}
