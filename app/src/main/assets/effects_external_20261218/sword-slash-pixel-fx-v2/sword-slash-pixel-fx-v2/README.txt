SWORD SLASH PIXEL FX v2 - eight new pixel-art sword slashes, in three colours
===============================================================================

Eight slashes that v1 doesn't have, each in violet (v1's colours), ember and
frost: 8 animations a colour, 24 in all, on transparent sprite sheets at v1's
native size (80x64 cells), and every frame as its own PNG. v1's three swings,
hit spark and sound are in the v1 download; nothing here replaces them. Free
for any game, commercial or not (CC0, below).

ANIMATIONS (the same eight in every colour; each plays once and ends empty)
  slash-arc       9 frames  462 ms  an overhead arc: a half circle from
                                     behind, over the head and down in front
                                     (fullest on frame 1)
  slash-diag      8 frames  411 ms  a diagonal cut: a long, shallow crescent
                                     from high behind to low in front (fullest
                                     on frame 1)
  slash-thrust    8 frames  411 ms  a thrust: a spearhead stabbed forward,
                                     about two thirds of its length on frame 0
                                     and all of it on frame 1, then shrinking
                                     to its tip (fullest on frame 1)
  slash-cross    10 frames  511 ms  two straight cuts that make an X: the
                                     first falls to the right, the second, two
                                     frames later, falls to the left (fullest
                                     on frame 3)
  slash-uppercut  9 frames  462 ms  a rising cut: a scoop from low behind,
                                     round the front and up (fullest on frame
                                     1)
  slash-cleave   10 frames  511 ms  a heavy chop: a broad crescent from
                                     overhead down to the ground, where two
                                     frames later a shock arc runs out along
                                     the floor on each side and sparks fly up
                                     (fullest on frame 3)
  slash-flick     7 frames  271 ms  two quick dagger cuts, the second below
                                     and in front of the first, one frame later
                                     (fullest on frame 1)
  slash-sweep     9 frames  462 ms  a low sweep: a flat crescent along the
                                     ground, from behind the swordsman across
                                     to ahead (fullest on frame 1)

  Every slash faces right. Frames are counted from 0; "fullest" is the frame
  with the most pixels, halo included. The pivot is the cell's centre (0.5,
  0.5), as in v1: put it on the swordsman's chest or hand, and flip the sprite
  horizontally for a swing to the left (Godot flip_h, Unity flipX, Phaser
  setFlipX); the pivot is the centre, so it stays put. slash-cleave and
  slash-sweep reach the ground: their lowest pixels are in cell rows 60 and 59
  (the halo reaches row 62), so a floor 29 px below the pivot (the bottom edge
  of row 60) suits both. In slash-cleave the atlas also marks where the blow
  lands: points.hit on frame 3, pixel (46, 60).

FOLDERS
  sheets/          fx-slash2-violet, fx-slash2-ember and fx-slash2-frost: each
                   a sheet (RGBA PNG), its atlas (JSON) and a Godot 4
                   SpriteFrames (.tres). A dithered dark halo follows the
                   bright edges (the blades' and the cleave's shock arcs), for
                   dark backgrounds (on light ones it reads as a dotted
                   outline).
  sheets-no-halo/  the same, with -clean in the name: the same frames without
                   the halo, for mid-toned or busy backgrounds (on near-white
                   ones the white edge fades: use sheets/ there)
  frames/          a folder for each colour: every frame (with its halo) as its
                   own 80x64 PNG, named as in the atlas (slash-arc-0.png and so
                   on), the empty last frames included
  previews/        a GIF of each animation in each colour at 4x on a dark
                   background
  recipe/          the three Pixelbolt recipes that draw every frame, and
                   make_slash2.py, which writes them (see MAKE YOUR OWN)
  pieces.json      the animations, frame counts, cell size, lengths and fullest
                   frames, by colour

USING THE SHEETS
  Every frame's rectangle and duration (ms) is in the atlas JSON; the sheet is
  a grid of equal cells, left to right, top to bottom. Frames run 40 to 80 ms
  (30 to 60 ms in slash-flick), short at the start and longer as the blade
  fades, so a slash lasts 271 to 511 ms. The three sheets have the same layout,
  frames and timing: swap the image to swap the colour. Scale only by whole
  numbers (2x, 3x, 4x) with nearest-neighbour filtering.
  Godot 4: copy a .tres and the PNG beside it into your project and set an
    AnimatedSprite2D's Sprite Frames to the .tres; the animation names are
    slash-arc, slash-diag, slash-thrust, slash-cross, slash-uppercut,
    slash-cleave, slash-flick, slash-sweep. For crisp pixels set the node's
    Texture Filter to Nearest.
  Unity (we tested the files in Godot 4 only): import the PNG as Sprite (2D and
    UI), Sprite Mode Multiple, Filter Mode Point, Compression None; in the
    Sprite Editor use Slice > Grid By Cell Size 80x64 and tick Keep Empty
    Rects, so the slashes keep their empty last frames. That also keeps the
    spare cells at the end of the sheet: use the frames the atlas lists, in its
    order.
  Phaser and PixiJS (untested): the atlas follows TexturePacker's JSON (Hash)
    layout, with each frame's 0-1 pivot (the cell's centre; in pixels under
    points.anchor_px), "animations" as lists of frame names and a "loops" map.
    Build each animation from those lists; neither loader reads the per-frame
    durations. In Phaser give each frame its duration in anims.create, in
    PixiJS use {texture, time} frames, and in Unity key the clip from the
    atlas's durations.

LICENCE
  CC0 1.0 Universal (public domain dedication): see LICENSE.txt. Use the art in
  any project, commercial or not, change it, no permission needed. Credit isn't
  required, but it is appreciated:
    "Pixel FX by Skulitom Rivskiy, made with Pixelbolt (github.com/skulitom/Pixelbolt)"

MAKE YOUR OWN
  Each recipe in recipe/ is one colour set as Pixelbolt shape layers; the three
  differ only in name and palette. recipe/make_slash2.py (Python 3, no
  packages) writes all three: change a shape or a colour there, or add a fourth
  palette, and run it in the recipe folder with: python make_slash2.py . (it
  overwrites the recipes beside it). Then rebuild with Node 20 or newer, for
  example:
    npx pixelbolt@0.22.0 compile fx-slash2-ember.fx.json --out fx-slash2-ember.pixel.json
    npx pixelbolt@0.22.0 render fx-slash2-ember.pixel.json --out fx-slash2-ember
  Pixelbolt's own atlas has the same frames, with the same 0-1 anchor and
  pivot. It keeps the anchor's pixel point under "anchorPx" (the shipped atlas:
  points.anchor_px) and gives the animations as objects, not as the shipped
  lists and "loops" map. Keep the shipped atlas when only the colours change.
  The no-halo sheet is the same recipe with every look's "halo" removed.

HOW IT WAS MADE (AI DISCLOSURE)
  Made by AI agents with Pixelbolt (MIT). A language model (Anthropic's Claude)
  wrote the recipes (and the Python script that writes them) from Pixelbolt's
  shape layers: the shapes' sizes and timing, colour ramps, glow and particle
  settings. Pixelbolt, our MIT-licensed pixel-art engine (version 0.22.0), then
  drew every frame with its own algorithms (no machine learning). No image
  model was used, and nothing was traced or sampled from anyone else's art.

LINKS
  Pixelbolt (make effects like these from JSON recipes): https://github.com/skulitom/Pixelbolt
  Try it in your browser: https://skulitom.github.io/Pixelbolt/playground/
