# Blender 4.x — cinematic layered broadcast overlay
# Run: blender -b --python tools/cinematic_layers.py
# Outputs a transparent 1920x1080 PNG and a reusable .blend scene.
import bpy, math, os
from mathutils import Vector

W, H = 1920, 1080
ROOT = bpy.path.abspath("//")
OUT = os.path.join(ROOT, "public")
os.makedirs(OUT, exist_ok=True)
PNG = os.path.join(OUT, "cinematic-layers-overlay.png")
BLEND = os.path.join(ROOT, "cinematic_layers_scene.blend")

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 64
scene.cycles.use_denoising = True
scene.render.resolution_x, scene.render.resolution_y = W, H
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.color_depth = "8"
scene.render.film_transparent = True
scene.render.filepath = PNG
scene.view_settings.view_transform = "AgX"
scene.view_settings.look = "AgX - Medium High Contrast"
scene.world.color = (0.015, 0.02, 0.018)

def mat(name, color, metallic=0, rough=.22, transmission=0, alpha=1, coat=.35):
    m = bpy.data.materials.new(name)
    m.diffuse_color = (*color, alpha)
    m.use_nodes = True
    bs = m.node_tree.nodes.get("Principled BSDF")
    bs.inputs["Base Color"].default_value = (*color, alpha)
    bs.inputs["Metallic"].default_value = metallic
    bs.inputs["Roughness"].default_value = rough
    bs.inputs["Transmission"].default_value = transmission
    bs.inputs["Alpha"].default_value = alpha
    bs.inputs["IOR"].default_value = 1.48
    bs.inputs["Coat Weight"].default_value = coat
    bs.inputs["Coat Roughness"].default_value = .12
    return m

gold = mat("Champagne gold | brushed metal", (.58,.36,.12), .88, .22)
gold_hi = mat("Pale gold | polished edge", (.82,.62,.30), .92, .16)
emerald = mat("Emerald optical glass", (.018,.22,.13), .12, .12, .88)
smoked = mat("Smoked graphite glass", (.025,.045,.043), .22, .10, .82)
clear = mat("Clear architectural glass", (.40,.55,.49), .05, .08, .94)

def plate(name, loc, dims, material, angle=0, bevel=.05):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc, rotation=(0,0,math.radians(angle)))
    o=bpy.context.object; o.name=name; o.dimensions=dims
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    o.data.materials.append(material)
    if bevel:
        b=o.modifiers.new("Machined glass bevel","BEVEL"); b.width=bevel; b.segments=5
        o.modifiers.new("Weighted optical normals","WEIGHTED_NORMAL")
    return o

def rail(name, a, b, radius, material):
    c=bpy.data.curves.new(name,"CURVE"); c.dimensions="3D"; c.bevel_depth=radius; c.bevel_resolution=4
    s=c.splines.new("POLY"); s.points.add(1); s.points[0].co=(*a,1); s.points[1].co=(*b,1)
    o=bpy.data.objects.new(name,c); bpy.context.collection.objects.link(o); o.data.materials.append(material)
    return o

def frame(name,cx,cy,z,w,h,r,material,angle=0):
    a=math.radians(angle); ca,sa=math.cos(a),math.sin(a)
    p=[(-w/2,-h/2),(w/2,-h/2),(w/2,h/2),(-w/2,h/2)]
    p=[(cx+x*ca-y*sa,cy+x*sa+y*ca,z) for x,y in p]
    for i in range(4): rail(name,p[i],p[(i+1)%4],r,material)

# All coordinates intentionally keep the right half open for title and logos.
plate("01 | floating smoked-glass foundation",(-5.25,-2.05,.05),(7.4,3.35,.22),smoked,-8,.12)
plate("02 | emerald translucent blade",(-4.65,-1.65,.34),(6.2,1.62,.12),emerald,13,.07)
plate("03 | clear floating glass plate",(-3.95,-.75,.72),(5.6,2.45,.10),clear,-17,.075)
plate("04 | dark smoked upper plate",(-5.55,-.10,1.02),(3.85,1.12,.14),smoked,24,.06)
plate("05 | emerald inset panel",(-6.35,-1.18,1.20),(2.65,.62,.09),emerald,-9,.035)
plate("06 | vertical glass fin A",(-7.15,.10,.88),(.18,3.35,.10),clear,10,.035)
plate("07 | vertical glass fin B",(-5.75,.34,1.38),(.12,2.75,.09),emerald,-13,.025)
plate("08 | diagonal glass shard",(-3.65,-1.02,1.55),(.16,3.55,.08),smoked,33,.025)
frame("09 | champagne gold perimeter",-5.15,-1.20,1.72,6.85,2.70,.035,gold,-10)
rail("10 | long diagonal gold spine",(-8.55,-2.62,1.88),(-2.05,.12,1.88),.026,gold_hi)
rail("11 | lower gold rail",(-8.70,-2.95,1.52),(-2.30,-2.12,1.52),.022,gold)
rail("12 | vertical gold accent",(-7.90,-2.65,1.94),(-7.10,.62,1.94),.024,gold_hi)
rail("13 | short floating gold segment",(-4.30,.25,1.95),(-2.65,-.18,1.95),.035,gold_hi)
for i,p in enumerate([(-7.90,-2.65,1.96),(-2.30,-2.12,1.54),(-4.30,.25,1.98),(-8.55,-2.62,1.90)]):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=24,ring_count=12,radius=.075,location=p)
    o=bpy.context.object; o.name=f"14 | precision gold joint {i+1}"; o.scale=(1,1,.55); o.data.materials.append(gold_hi)

em=bpy.data.materials.new("Emerald edge illumination"); em.use_nodes=True
n=em.node_tree.nodes; n.clear(); out=n.new("ShaderNodeOutputMaterial"); e=n.new("ShaderNodeEmission")
e.inputs["Color"].default_value=(.025,.42,.20,1); e.inputs["Strength"].default_value=1.8
em.node_tree.links.new(e.outputs[0],out.inputs["Surface"])
rail("15 | emerald luminous edge",(-8.15,-1.80,2.02),(-5.65,-1.28,2.02),.012,em)
rail("16 | emerald luminous edge",(-5.10,-2.10,1.78),(-2.70,-1.78,1.78),.010,em)

def area(name,loc,target,power,color,size,shape="DISK",size_y=None):
    bpy.ops.object.light_add(type="AREA",location=loc); l=bpy.context.object; l.name=name
    l.data.energy=power; l.data.color=color; l.data.shape=shape; l.data.size=size
    if shape=="RECTANGLE" and size_y: l.data.size_y=size_y
    l.rotation_euler=(Vector(target)-l.location).to_track_quat("-Z","Y").to_euler()
area("Warm gold softbox",(-6,3,7),(-5,-1,0),1450,(1,.78,.48),5)
area("Emerald rim",(-2,1,4),(-5,-1,0),1100,(.12,.8,.43),3)
area("Cool glass strip",(-8,-4,5),(-5,-1,0),950,(.58,.78,.82),4,"RECTANGLE",1)
area("Gold edge kicker",(-3,-4,3),(-5,-1,0),700,(1,.58,.22),2.5)

bpy.ops.object.camera_add(location=(0,0,22)); cam=bpy.context.object
cam.name="Broadcast overlay | orthographic camera"; cam.data.type="ORTHO"; cam.data.ortho_scale=19.2
cam.rotation_euler=(0,0,0); scene.camera=cam
scene.use_nodes=True; tree=scene.node_tree; tree.nodes.clear()
rl=tree.nodes.new("CompositorNodeRLayers"); glare=tree.nodes.new("CompositorNodeGlare")
glare.glare_type="FOG_GLOW"; glare.quality="HIGH"; glare.threshold=1.4; glare.size=7
comp=tree.nodes.new("CompositorNodeComposite"); tree.links.new(rl.outputs["Image"],glare.inputs["Image"]); tree.links.new(glare.outputs["Image"],comp.inputs["Image"])
for screen in bpy.data.screens:
    for a in screen.areas:
        if a.type=="VIEW_3D": a.spaces.active.region_3d.view_perspective="CAMERA"
bpy.ops.wm.save_as_mainfile(filepath=BLEND)
bpy.ops.render.render(write_still=True)
print("DONE:",PNG,BLEND)
