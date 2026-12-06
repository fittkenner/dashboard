"""Builds and renders a 3D explainer short in Blender from a JSON plan (no code from the AI is ever run).

On your computer (GPU):  blender -b --factory-startup -P scene3d.py -- plan.json out_dir [--preview] [--cpu]
As a Python module:      python scene3d.py plan.json out_dir [--preview] [--cpu]      (pip install bpy)
--preview renders one still per shot, to check the look quickly.
plan.json = {"palette": {...}, "objects": [...], "shots": [...], "durations": [seconds per shot], "fps": 30,
             "width": 1080, "height": 1920, "samples": 64}
Writes out_dir/f_0001.jpg ... (one per frame) and prints "GPU: <name>" or "GPU: none (CPU)".
"""
import bpy, json, math, sys, os
from mathutils import Vector, Euler

SHAPES = {"cube", "roundcube", "sphere", "cylinder", "cone", "torus", "plane", "coin", "capsule", "text", "tube", "wedge"}
MATS = {"plastic", "metal", "glass", "rubber", "glow", "matte", "wood"}


def hexcol(h, alpha=1.0):
    h = str(h or "#cccccc").lstrip("#")
    if len(h) == 3: h = "".join(c * 2 for c in h)
    try: r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    except ValueError: r = g = b = 0.8
    lin = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (lin(r), lin(g), lin(b), alpha)


def vec(v, n=3, d=0.0, lo=-50, hi=50):
    v = list(v) if isinstance(v, (list, tuple)) else [v] * n
    v = (v + [d] * n)[:n]
    out = []
    for x in v:
        try: x = float(x)
        except (TypeError, ValueError): x = d
        out.append(max(lo, min(hi, x if math.isfinite(x) else d)))
    return out


def ease(t): return t * t * (3 - 2 * t)


# ───────── scene setup ─────────
def enable_gpu():
    """Uses the best GPU backend there is: OptiX / CUDA (NVIDIA), HIP (AMD), Metal (Mac), oneAPI (Intel)."""
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception:
        return None
    for backend in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
        try:
            prefs.compute_device_type = backend
        except Exception:
            continue
        try: prefs.refresh_devices()
        except Exception: prefs.get_devices()
        gpus = [d for d in prefs.devices if d.type == backend]
        if gpus:
            for d in prefs.devices: d.use = d.type == backend
            return f"{backend} " + ", ".join(sorted({d.name for d in gpus}))
    return None


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    return bpy.context.scene


FLAT = False   # 2D look: flat colors, dark outlines, front camera (set from plan["style"] == "flat")


def flat_material(name, color, strength=1.0, outline=False):
    """Flat 2D color (emission only, so the hex shows exactly). outline=True: the back faces of an inverted hull."""
    m = bpy.data.materials.new(name); m.use_nodes = True
    nt = m.node_tree; nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial"); em = nt.nodes.new("ShaderNodeEmission"); em.name = "flat"
    em.inputs["Color"].default_value = hexcol(color); em.inputs["Strength"].default_value = strength
    if outline:
        geo = nt.nodes.new("ShaderNodeNewGeometry"); tr = nt.nodes.new("ShaderNodeBsdfTransparent"); mix = nt.nodes.new("ShaderNodeMixShader")
        nt.links.new(geo.outputs["Backfacing"], mix.inputs[0]); nt.links.new(em.outputs[0], mix.inputs[1]); nt.links.new(tr.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], out.inputs["Surface"])
    else:
        nt.links.new(em.outputs[0], out.inputs["Surface"])
    return m


def glow_input(mat):
    n = mat.node_tree.nodes
    return n["flat"].inputs["Strength"] if "flat" in n else n["Principled BSDF"].inputs["Emission Strength"]


def material(name, color, kind, palette):
    if FLAT:
        return flat_material(name, color, 1.25 if kind == "glow" else 1.0)
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree; b = nt.nodes.get("Principled BSDF")
    b.inputs["Base Color"].default_value = hexcol(color)
    rough = {"plastic": 0.35, "metal": 0.22, "glass": 0.03, "rubber": 0.85, "glow": 0.5, "matte": 0.95, "wood": 0.7}[kind]
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = 1.0 if kind == "metal" else 0.0
    if kind == "glass":
        b.inputs["Transmission Weight"].default_value = 0.92
        b.inputs["IOR"].default_value = 1.45
    if kind in ("plastic",):
        b.inputs["Coat Weight"].default_value = 0.4
    b.inputs["Emission Color"].default_value = hexcol(color)
    b.inputs["Emission Strength"].default_value = 3.0 if kind == "glow" else 0.0
    return m


def add_shape(o, palette):
    shape = o["shape"]; sx, sy, sz = o["size"]
    if shape in ("cube", "roundcube", "wedge"):
        bpy.ops.mesh.primitive_cube_add(size=1)
    elif shape == "sphere":
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.5, segments=40, ring_count=20)
    elif shape in ("cylinder", "coin", "tube"):
        bpy.ops.mesh.primitive_cylinder_add(radius=0.5, depth=1, vertices=48)
    elif shape == "cone":
        bpy.ops.mesh.primitive_cone_add(radius1=0.5, radius2=0, depth=1, vertices=48)
    elif shape == "torus":
        bpy.ops.mesh.primitive_torus_add(major_radius=0.5, minor_radius=0.12 if not o.get("thick") else 0.2, major_segments=64, minor_segments=20)
    elif shape == "plane":
        bpy.ops.mesh.primitive_plane_add(size=1)
    elif shape == "capsule":
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.5, segments=40, ring_count=20)
    elif shape == "text":
        bpy.ops.object.text_add()
        ob = bpy.context.object
        ob.data.body = str(o.get("text", "?"))[:16]
        ob.data.align_x = "CENTER"; ob.data.align_y = "CENTER"
        ob.data.extrude = 0.06; ob.data.bevel_depth = 0.01
        ob.rotation_mode = "XYZ"
    ob = bpy.context.object
    ob.name = o["id"]
    if shape != "text":
        ob.scale = (sx, sy, sz)
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        if shape == "wedge":   # slanted top
            for v in ob.data.vertices:
                if v.co.z > 0 and v.co.y > 0: v.co.z -= sz * 0.9
        if shape == "tube":    # hollow pipe
            mod = ob.modifiers.new("hollow", "SOLIDIFY"); mod.thickness = min(sx, sy) * 0.12
            import bmesh
            bm = bmesh.new(); bm.from_mesh(ob.data)
            bmesh.ops.delete(bm, geom=[f for f in bm.faces if abs(f.normal.z) > 0.9], context="FACES")
            bm.to_mesh(ob.data); bm.free()
        if shape in ("cube", "roundcube", "cylinder", "coin", "wedge", "cone", "tube"):
            bev = ob.modifiers.new("bevel", "BEVEL")
            bev.width = min(sx, sy, sz) * (0.12 if shape == "roundcube" else 0.04)
            bev.segments = 4 if shape == "roundcube" else 2
            bev.limit_method = "ANGLE"
        if shape in ("sphere", "capsule", "torus", "cylinder", "coin", "cone", "tube", "roundcube"):
            for p in ob.data.polygons: p.use_smooth = True
            if shape != "sphere":
                try: ob.modifiers.new("ws", "WEIGHTED_NORMAL")
                except Exception: pass
    else:
        s = max(sx, sy, sz)
        ob.scale = (s, s, s)
    ob.data.materials.append(material(o["id"] + "_m", o.get("color", palette["accent"]), o["material"], palette))
    if FLAT and shape != "plane":   # cartoon outline: a slightly bigger, inside-out copy whose back shows as a dark line
        ob.data.materials.append(flat_material(o["id"] + "_line", palette.get("line", "#0b0d18"), 1.0, outline=True))
        sol = ob.modifiers.new("outline", "SOLIDIFY"); sol.thickness = -max(0.012, min(o["size"]) * 0.05); sol.offset = 1
        sol.use_flip_normals = True; sol.material_offset = 1
    ob.location = o["pos"]
    ob.rotation_euler = Euler([math.radians(a) for a in o["rot"]])
    return ob


def world_and_lights(scene, palette):
    world = bpy.data.worlds.new("w"); scene.world = world; world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = hexcol(palette["bg"]); bg.inputs["Strength"].default_value = 1.0
    if FLAT:   # 2D: just the flat background color, no floor or lights (every color is exact)
        return
    # Floor that curves up into a backdrop (no visible horizon)
    bpy.ops.mesh.primitive_plane_add(size=60, location=(0, 0, 0))
    floor = bpy.context.object; floor.name = "floor"
    floor.data.materials.append(material("floor_m", palette["floor"], "matte", palette))
    bpy.ops.mesh.primitive_cylinder_add(radius=18, depth=60, vertices=64, location=(0, 18, 18), rotation=(0, math.radians(90), 0))
    back = bpy.context.object; back.name = "backdrop"
    back.data.materials.append(material("back_m", palette["bg"], "matte", palette))
    for p in back.data.polygons: p.use_smooth = True
    # Key, rim (accent color) and fill
    def area(name, loc, energy, color, size):
        bpy.ops.object.light_add(type="AREA", location=loc)
        l = bpy.context.object; l.name = name; l.data.energy = energy; l.data.color = hexcol(color)[:3]; l.data.size = size
        c = l.constraints.new("TRACK_TO"); c.target = bpy.data.objects["look"]; c.track_axis = "TRACK_NEGATIVE_Z"; c.up_axis = "UP_Y"
    area("key", (-4, -5, 7), 1400, "#fff3e4", 5)
    area("rim", (5, 4, 4), 900, palette["accent"], 3)
    area("fill", (5, -6, 2), 500, "#cfe0ff", 6)
    area("top", (0, 0, 9), 400, "#ffffff", 8)


# ───────── animation ─────────
def key_transform(ob, frame, loc=None, rot=None, scale=None):
    if loc is not None: ob.location = loc; ob.keyframe_insert("location", frame=frame)
    if rot is not None: ob.rotation_euler = rot; ob.keyframe_insert("rotation_euler", frame=frame)
    if scale is not None: ob.scale = scale; ob.keyframe_insert("scale", frame=frame)


def key_transform_q(ob, frame, loc=None, rot=None, scale=None):
    if loc is not None: ob.location = loc; ob.keyframe_insert("location", frame=frame)
    if rot is not None: ob.rotation_quaternion = rot; ob.keyframe_insert("rotation_quaternion", frame=frame)
    if scale is not None: ob.scale = scale; ob.keyframe_insert("scale", frame=frame)


def bounds(objs):
    pts = []
    for ob in objs:
        if ob.type in ("MESH", "FONT", "CURVE"):
            pts += [ob.matrix_world @ Vector(c) for c in ob.bound_box]
    if not pts: return Vector((0, 0, 0.5)), 1.0
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return (lo + hi) / 2, max((hi - lo).length / 2, 0.3)


def build(plan, out_dir, preview=False):
    scene = reset()
    fps = int(plan.get("fps", 30))
    W, H = int(plan.get("width", 1080)), int(plan.get("height", 1920))
    global FLAT
    FLAT = plan.get("style") == "flat"
    pal = {"bg": "#14182a", "floor": "#1d2236", "accent": "#ff4d6d", **(plan.get("palette") or {})}
    scene.render.fps = fps; scene.render.resolution_x = W; scene.render.resolution_y = H; scene.render.resolution_percentage = 100
    scene.render.engine = "CYCLES"
    gpu = None if plan.get("cpu") else enable_gpu()
    scene.cycles.device = "GPU" if gpu else "CPU"
    print("GPU:", gpu or "none (CPU)", flush=True)
    scene.cycles.samples = int(plan.get("samples", 64 if gpu else 24)); scene.cycles.use_denoising = True
    scene.cycles.use_adaptive_sampling = True; scene.cycles.adaptive_threshold = 0.02
    scene.cycles.max_bounces = 6; scene.cycles.transmission_bounces = 6; scene.cycles.glossy_bounces = 3
    scene.render.use_persistent_data = True
    if FLAT: scene.view_settings.view_transform = "Standard"
    else: scene.view_settings.view_transform = "AgX"; scene.view_settings.look = "AgX - Punchy"
    scene.render.image_settings.file_format = "JPEG"; scene.render.image_settings.quality = 94; scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False

    look = bpy.data.objects.new("look", None); scene.collection.objects.link(look)
    world_and_lights(scene, pal)

    # Objects (all of them; each appears in the shot that shows it)
    objs, specs = {}, {}
    for o in plan.get("objects", [])[:40]:
        oid = str(o.get("id", "")).strip()[:24]
        if not oid or oid in objs or oid in ("look", "floor", "backdrop", "key", "rim", "fill", "cam"): continue
        o = {"id": oid, "shape": o.get("shape") if o.get("shape") in SHAPES else "roundcube", "size": vec(o.get("size", 1), 3, 1, 0.02, 12),
             "pos": vec(o.get("pos", 0), 3, 0, -12, 12), "rot": vec(o.get("rot", 0), 3, 0, -720, 720), "color": o.get("color"),
             "material": o.get("material") if o.get("material") in MATS else "plastic", "text": o.get("text", ""), "thick": o.get("thick")}
        objs[oid] = add_shape(o, pal); specs[oid] = o

    shots = plan.get("shots", [])
    durs = [max(0.8, float(d)) for d in plan.get("durations", [])] or [3.0] * len(shots)
    shots = (shots + [{}] * len(durs))[:len(durs)]
    starts, f = [], 1
    for d in durs: starts.append(f); f += max(2, round(d * fps))
    end_frame = f - 1
    scene.frame_start, scene.frame_end = 1, end_frame

    # Everything starts hidden (scale 0) unless shown in the first shot
    shown = set()
    for oid, ob in objs.items():
        ob["rest"] = list(ob.scale)
        key_transform(ob, 1, loc=ob.location.copy(), rot=ob.rotation_euler.copy(), scale=(0.0001,) * 3)

    # Arrow that points at the highlighted part
    # Arrow (tip at its origin, body along +Z), aimed at the highlighted part from the side
    bpy.ops.mesh.primitive_cone_add(radius1=0.16, radius2=0, depth=0.36, vertices=32, location=(0, 0, 0.18), rotation=(math.pi, 0, 0))
    tip = bpy.context.object; tip.name = "arrow"
    bpy.ops.mesh.primitive_cylinder_add(radius=0.055, depth=0.6, vertices=24, location=(0, 0, 0.66))
    shaft = bpy.context.object
    bpy.ops.object.select_all(action="DESELECT"); tip.select_set(True); shaft.select_set(True)
    bpy.context.view_layer.objects.active = tip; bpy.ops.object.join()
    tip.data.materials.clear(); tip.data.materials.append(material("arrow_m", pal["accent"], "glow", pal))
    for p_ in tip.data.polygons: p_.use_smooth = True
    tip.rotation_mode = "QUATERNION"
    key_transform_q(tip, 1, scale=(0.0001,) * 3)

    cam_data = bpy.data.cameras.new("cam"); cam_data.lens = 32; cam_data.sensor_fit = "VERTICAL"; cam_data.sensor_height = 36
    cam = bpy.data.objects.new("cam", cam_data); scene.collection.objects.link(cam); scene.camera = cam
    tc = cam.constraints.new("TRACK_TO"); tc.target = look; tc.track_axis = "TRACK_NEGATIVE_Z"; tc.up_axis = "UP_Y"
    hfov = 2 * math.atan((36 * W / H) / 2 / cam_data.lens)
    if FLAT: cam_data.type = "ORTHO"; cam_data.clip_end = 200

    az0 = -35.0
    for i, (sh, a) in enumerate(zip(shots, starts)):
        b = a + max(2, round(durs[i] * fps)) - 1
        n = b - a
        at = lambda t: a + round(n * t)
        # Show (pop in, staggered so something new lands every half second)
        new = [x for x in sh.get("show", []) if x in objs and x not in shown]
        if i == 0 and not new and not shown: new = list(objs)[:6]
        for k, oid in enumerate(new):
            ob = objs[oid]; s0 = at(min(0.6, 0.08 + 0.12 * k)); rest = ob["rest"]
            key_transform(ob, max(a, s0 - 1), scale=(0.0001,) * 3)
            key_transform(ob, s0 + round(fps * 0.25), scale=[r * 1.12 for r in rest])
            key_transform(ob, s0 + round(fps * 0.4), scale=rest)
            shown.add(oid)
        for oid in sh.get("hide", []):
            if oid in objs and oid in shown:
                ob = objs[oid]; key_transform(ob, at(0.1), scale=ob["rest"]); key_transform(ob, at(0.35), scale=(0.0001,) * 3); shown.discard(oid)
        # Moves (exploded views, a part sliding into place, a lid opening…)
        for mv in sh.get("moves", [])[:12]:
            oid = mv.get("id")
            if oid not in objs: continue
            ob = objs[oid]; t0, t1 = at(0.15), at(0.8)
            key_transform(ob, t0, loc=ob.location.copy(), rot=ob.rotation_euler.copy())
            loc = vec(mv["to"], 3, 0, -12, 12) if "to" in mv else list(ob.location)
            rot = Euler([math.radians(x) for x in vec(mv["rot"], 3, 0, -720, 720)]) if "rot" in mv else ob.rotation_euler.copy()
            key_transform(ob, t1, loc=loc, rot=rot)
        for oid in sh.get("spin", [])[:6]:
            if oid in objs:
                ob = objs[oid]; r = ob.rotation_euler.copy(); key_transform(ob, a, rot=r.copy())
                r.z += math.radians(360 * max(1, durs[i] / 3)); key_transform(ob, b, rot=r)
        # Camera: frame the focus at the END of the shot, then move (orbit / push / pull / top / low / side)
        scene.frame_set(b)
        focus = [objs[x] for x in (sh.get("focus") if isinstance(sh.get("focus"), list) else [sh.get("focus")]) if x in objs] or [objs[x] for x in shown] or list(objs.values())
        c, r = bounds(focus)
        dist = r / math.sin(hfov / 2) * 1.05 + 0.6
        kind = sh.get("camera", ["orbit", "push", "orbit", "pull", "low", "top"][i % 6])
        az = az0 + (25 if i % 2 else -25); el = 22.0
        z0, z1, a0, a1, e0, e1 = 1.0, 1.0, az - 18, az + 18, el, el
        if kind == "push": z0, z1, a0, a1 = 1.3, 0.85, az - 5, az + 5
        elif kind == "pull": z0, z1, a0, a1 = 0.8, 1.25, az + 5, az - 5
        elif kind == "top": e0, e1, a0, a1 = 62, 72, az - 15, az + 15
        elif kind == "low": e0, e1, z0, z1 = 6, 12, 1.1, 0.95
        elif kind == "side": a0, a1 = 75, 95
        if FLAT:   # 2D: straight-on camera; push/pull zoom, others drift sideways a little
            base = 2 * r * 1.2 / (W / H)
            z0, z1 = {"push": (1.25, 0.9), "pull": (0.9, 1.25)}.get(kind, (1.05, 1.0))
            a0, a1 = {"orbit": (-6, 6), "side": (6, -6)}.get(kind, (0, 0)); e0 = e1 = 70 if kind == "top" else 4
            cam_data.ortho_scale = base
            for fr, zz in ((a, z0), (b, z1)):
                cam_data.ortho_scale = base * zz; cam_data.keyframe_insert("ortho_scale", frame=fr)
            dist = 30
        for fr, zz, aa, ee in ((a, z0, a0, e0), (b, z1, a1, e1)):
            d = (dist if FLAT else dist * zz); ar, er = math.radians(aa), math.radians(ee)
            key_transform(cam, fr, loc=(c.x + d * math.sin(ar) * math.cos(er), c.y - d * math.cos(ar) * math.cos(er), max(0.25, c.z + d * math.sin(er))))
            key_transform(look, fr, loc=c.copy())
        # Highlight: the arrow points at it from the side (as seen from the camera) and it glows
        hl = sh.get("highlight")
        if hl in objs:
            hc, hr = bounds([objs[hl]])
            view = (hc - Vector(cam.location)).normalized()
            side = view.cross(Vector((0, 0, 1)))
            if side.length < 1e-3: side = Vector((1, 0, 0))
            d = (side.normalized() * 0.75 + Vector((0, 0, 0.75))).normalized()   # up and to the side
            size = max(0.35, min(1.6, hr * 1.4))
            q = Vector((0, 0, 1)).rotation_difference(d)
            gap = lambda k: hc + d * (hr * 0.9 + k * size)
            key_transform_q(tip, max(1, a), loc=gap(0.5), rot=q, scale=(0.0001,) * 3)
            key_transform_q(tip, at(0.2), loc=gap(0.15), rot=q, scale=(size,) * 3)
            key_transform_q(tip, at(0.5), loc=gap(0.0), rot=q, scale=(size,) * 3)
            key_transform_q(tip, at(0.75), loc=gap(0.12), rot=q, scale=(size,) * 3)
            key_transform_q(tip, at(0.92), loc=gap(0.0), rot=q, scale=(size,) * 3)
            key_transform_q(tip, b, loc=gap(0.0), rot=q, scale=(0.0001,) * 3)
            es = glow_input(objs[hl].data.materials[0]); base = es.default_value
            es.default_value = base; es.keyframe_insert("default_value", frame=a)
            es.default_value = base + (0.6 if FLAT else 1.2); es.keyframe_insert("default_value", frame=at(0.4))
            es.default_value = base; es.keyframe_insert("default_value", frame=b)

    # Smooth moves inside a shot, hard cuts between shots
    for ob in [cam, look, tip] + list(objs.values()):
        ad = ob.animation_data
        if ad and ad.action:
            for fc in fcurves_of(ad.action):
                for kp in fc.keyframe_points: kp.interpolation = "BEZIER"; kp.easing = "AUTO"
    zoom = fcurves_of(cam_data.animation_data.action) if cam_data.animation_data and cam_data.animation_data.action else []
    for fc in fcurves_of(cam.animation_data.action) + fcurves_of(look.animation_data.action) + zoom:
        for kp in fc.keyframe_points:
            kp.handle_left_type = kp.handle_right_type = "AUTO_CLAMPED"
        pts = fc.keyframe_points
        for j in range(1, len(pts), 2): pts[j].interpolation = "CONSTANT"   # end-of-shot key jumps to the next shot (a cut)

    os.makedirs(out_dir, exist_ok=True)
    if preview:   # one still from the middle of each shot, to check the look quickly
        for i, a in enumerate(starts):
            scene.frame_set(a + round(durs[i] * fps * 0.6))
            scene.render.filepath = os.path.join(out_dir, f"shot_{i + 1:02d}.jpg")
            bpy.ops.render.render(write_still=True)
        return scene
    scene.render.filepath = os.path.join(out_dir, "f_")
    bpy.ops.render.render(animation=True)
    return scene


def fcurves_of(action):
    """Blender 4.4+ keeps f-curves in layers/strips/channelbags; older versions on action.fcurves."""
    try:
        if hasattr(action, "fcurves") and len(action.fcurves): return list(action.fcurves)
    except Exception: pass
    out = []
    for layer in getattr(action, "layers", []):
        for strip in layer.strips:
            for bag in getattr(strip, "channelbags", []): out += list(bag.fcurves)
    return out


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    args = [a for a in argv if not a.startswith("--")]
    plan = json.load(open(args[0]))
    if "--cpu" in argv: plan["cpu"] = True
    build(plan, args[1], preview="--preview" in argv)
