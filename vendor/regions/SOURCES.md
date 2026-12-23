# regions.json

Outlines of US mountain ranges, deserts and valleys, used for "Welcome to…" (see `checkRegions` in index.html).
Simplified to roughly 250 to 1,500 m, so a border can be off by about that much.

- US EPA Level III and IV Ecoregions (public domain): most deserts, ranges and valleys
- Natural Earth 10m geography regions (public domain): ranges in Alaska, Wasatch, Front Range, Mogollon Rim and a few others
- UC Davis American Viticultural Areas (CC0): valleys such as Napa, Shenandoah and Verde

Each entry: `n` spoken name, `t` Wikipedia title, `k` kind, `a` area in km², `b` bounding box, `p` rings.
Coordinates are lon, lat in thousandths of a degree; each ring starts with an absolute point, then differences. Inside is even-odd over all rings.
