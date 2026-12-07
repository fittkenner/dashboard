"""Builds and renders a 3D explainer short in Blender from a JSON plan (no code from the AI is ever run).

On your computer (GPU):  blender -b --factory-startup -P scene3d.py -- plan.json out_dir [--preview] [--cpu] [--cache=DIR]
As a Python module:      python scene3d.py plan.json out_dir [--preview] [--cpu]      (pip install bpy)
--preview renders one still per shot, to check the look quickly.
plan.json = {"palette": {...}, "objects": [...], "shots": [...], "durations": [seconds per shot], "fps": 30,
             "width": 1080, "height": 1920, "samples": 64}
Writes out_dir/f_0001.jpg ... (one per frame) and prints "GPU: <name>" or "GPU: none (CPU)".
--cache=DIR keeps every frame drawn under its fingerprint (the renderer, the look, the size and quality, and the value
of everything animated at that frame): a frame that looks exactly the same in a new version (or later in the video)
is copied, not drawn again. It prints "REUSED: <n> of <total>".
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


def material(name, color, kind, palette):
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
    ob.location = o["pos"]
    ob.rotation_euler = Euler([math.radians(a) for a in o["rot"]])
    return ob


def world_and_lights(scene, palette):
    world = bpy.data.worlds.new("w"); scene.world = world; world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = hexcol(palette["bg"]); bg.inputs["Strength"].default_value = 1.0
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


def frame_prints(plan, end_frame, gpu):
    """One fingerprint per frame from what the camera would really see: the renderer, the size and quality, then at
    that frame every visible object (where it is, its shape and size, its text), the camera, the lights and the value
    of every material and world input. A part still hidden (scale 0) or a curve that doesn't move adds nothing, so a
    change in a later scene leaves the earlier frames' fingerprints as they were. Same fingerprint, same picture."""
    import hashlib
    base = hashlib.sha256()
    base.update(open(os.path.abspath(__file__), "rb").read())
    base.update(json.dumps({k: plan.get(k) for k in ("palette", "width", "height", "samples", "cpu")}, sort_keys=True, default=str).encode())
    base.update(f"{bpy.app.version_string}|{bool(gpu)}".encode())
    base = base.hexdigest()
    scene = bpy.context.scene
    num = lambda v: ",".join(f"{x:.4f}" for x in v) if hasattr(v, "__len__") else f"{float(v):.4f}"
    def inputs(tree, tag):
        out = []
        for n in sorted(tree.nodes, key=lambda n: n.name):
            for i in n.inputs:
                v = getattr(i, "default_value", None)
                if v is None or i.is_linked: continue
                try: out.append(f"{tag}.{n.name}.{i.identifier}={num(v)}")
                except (TypeError, ValueError): pass
        return out
    prints = []
    for f in range(1, end_frame + 1):
        scene.frame_set(f)
        parts, mats = [], set()
        for ob in sorted(scene.objects, key=lambda o: o.name):
            if ob.type in ("MESH", "FONT", "CURVE"):
                if max(abs(x) for x in ob.matrix_world.to_scale()) < 0.001: continue   # still hidden: not in the picture
                parts.append(f"{ob.name}|{ob.type}|{getattr(ob.data, 'body', '')}|{len(getattr(ob.data, 'vertices', []))}|{num(ob.dimensions)}|{num([x for r in ob.matrix_world for x in r])}")
                for slot in ob.material_slots:
                    if slot.material: mats.add(slot.material)
            elif ob.type == "LIGHT":
                parts.append(f"{ob.name}|L|{ob.data.type}|{ob.data.energy:.4f}|{num(ob.data.color)}|{num([x for r in ob.matrix_world for x in r])}")
            elif ob.type == "CAMERA":
                d = ob.data.dof
                parts.append(f"{ob.name}|C|{ob.data.lens:.4f}|{num([x for r in ob.matrix_world for x in r])}|{d.use_dof}|{d.focus_distance:.4f}|{d.aperture_fstop:.4f}|{d.focus_object.name if d.focus_object else ''}")
            else:   # empties: where the camera looks and focuses
                parts.append(f"{ob.name}|{ob.type}|{num([x for r in ob.matrix_world for x in r])}")
        for m in sorted(mats, key=lambda m: m.name):
            if m.node_tree: parts += inputs(m.node_tree, m.name)
        if scene.world and scene.world.node_tree: parts += inputs(scene.world.node_tree, "world")
        prints.append(hashlib.sha256((base + "\n" + "\n".join(parts)).encode()).hexdigest()[:40])
    scene.frame_set(1)
    return prints


def link(src, dst):
    try: os.link(src, dst)
    except OSError:
        import shutil; shutil.copyfile(src, dst)


def build(plan, out_dir, preview=False, cache=None):
    scene = reset()
    fps = int(plan.get("fps", 30))
    W, H = int(plan.get("width", 1080)), int(plan.get("height", 1920))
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
    scene.view_settings.view_transform = "AgX"; scene.view_settings.look = "AgX - Punchy"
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
        for fr, zz, aa, ee in ((a, z0, a0, e0), (b, z1, a1, e1)):
            d = dist * zz; ar, er = math.radians(aa), math.radians(ee)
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
            bsdf = objs[hl].active_material.node_tree.nodes["Principled BSDF"]
            es = bsdf.inputs["Emission Strength"]; base = es.default_value
            es.default_value = base; es.keyframe_insert("default_value", frame=a)
            es.default_value = base + 1.2; es.keyframe_insert("default_value", frame=at(0.4))
            es.default_value = base; es.keyframe_insert("default_value", frame=b)

    # Smooth moves inside a shot, hard cuts between shots
    for ob in [cam, look, tip] + list(objs.values()):
        ad = ob.animation_data
        if ad and ad.action:
            for fc in fcurves_of(ad.action):
                for kp in fc.keyframe_points: kp.interpolation = "BEZIER"; kp.easing = "AUTO"
    for fc in fcurves_of(cam.animation_data.action) + fcurves_of(look.animation_data.action):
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
    # Frames already in out_dir are kept (a render stopped halfway goes on from where it was)
    scene.render.use_overwrite = False
    scene.render.use_placeholder = False
    prints = frame_prints(plan, end_frame, gpu) if cache else []
    frame = lambda f: os.path.join(out_dir, f"f_{f:04d}.jpg")
    kept = lambda p: os.path.join(cache, p[:2], p + ".jpg")
    if cache:   # frames that look exactly like ones drawn before: copied from the cache, Blender skips them
        reused = 0
        for f, p in enumerate(prints, 1):
            if not os.path.exists(frame(f)) and os.path.exists(kept(p)):
                link(kept(p), frame(f)); reused += 1
                try: os.utime(kept(p))
                except OSError: pass
        print(f"REUSED: {reused} of {len(prints)}", flush=True)
    bpy.ops.render.render(animation=True)
    if cache:   # what was drawn now goes to the cache for the next version
        for f, p in enumerate(prints, 1):
            if os.path.exists(frame(f)) and not os.path.exists(kept(p)):
                os.makedirs(os.path.dirname(kept(p)), exist_ok=True)
                try: link(frame(f), kept(p))
                except OSError: pass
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
    cache = next((a.split("=", 1)[1] for a in argv if a.startswith("--cache=")), None)
    build(plan, args[1], preview="--preview" in argv, cache=cache)
