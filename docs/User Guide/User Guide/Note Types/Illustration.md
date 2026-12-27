# Illustration
> [!IMPORTANT]
> Illustration is a new type of note and is currently considered experimental/beta.

<figure class="image image-style-align-center"><img style="aspect-ratio:1920/1290;" src="Illustration_Illustration.webp" width="1920" height="1290"></figure>

An illustration note is a page to draw and paint on, made for picture books and for a tablet with a pencil. It has brushes that behave like paint, layers, shapes that can be reshaped later, and pages at print size with bleed. For writing by hand, use a <a class="reference-link" href="Handwriting.md">Handwriting</a> note, and for diagrams a <a class="reference-link" href="Canvas.md">Canvas</a> note.

A four-minute video paints one page from the first sketch to the printed file. To play it, press the _Watch the tutorial_ link under the tools, or select it in the <span class="tn-icon bx bx-dots-vertical-rounded"></span> menu at the top.

## Creating an illustration note

Right click an existing note in the <a class="reference-link" href="../Basic%20Concepts%20and%20Features/UI%20Elements/Note%20Tree.md">Note Tree</a>, select _Insert child note_ and look for _Illustration_. The drawing is saved in the note as you draw.

## Drawing

The tools are on the left of the page.

*   _Pencil_, _Watercolor_, _Gouache_ and _Ink_ paint. Pressing harder makes the line wider or darker, and tilting the pencil shades with its side.
*   _Eraser_ removes paint from the current layer.
*   _Shape_ fills the outline that you draw, with a flat color, a gradient or a watercolor wash.
*   _Reshape_ changes a line, a shape or an imported picture after it was drawn. Tap it, then drag a dot to bend it or drag the line to move it. _Duplicate_ and _Delete_ act on what is selected.
*   _Pick color_ takes a color from the page.

The sliders below the page set the size and the opacity of the current tool, or of the selected line or shape. Each brush remembers its own.

To undo, press <span class="tn-icon bx bx-undo"></span> _Undo_, tap the page with two fingers, or press <kbd>Ctrl</kbd>+<kbd>Z</kbd>.

## Moving around the page

*   Drag with one finger to move the page, and pinch with two fingers to zoom.
*   With a mouse, scroll to move the page, and hold <kbd>Ctrl</kbd> while scrolling to zoom.
*   <span class="tn-icon bx bx-expand-alt"></span> _Fit page_ shows the whole page again, and <span class="tn-icon bx bx-fullscreen"></span> gives the note the whole screen.

## Colors and layers

Press <span class="tn-icon bx bx-layer"></span> _Color and layers_ to open or close the panel on the right.

*   Each layer can be renamed, hidden, moved up or down and made see-through. With _Multiply_, a layer darkens what is below it, as in a sketch over paint.
*   A new drawing has a _Sketch_ layer above a _Color_ layer.
*   A drawing can have up to 40 layers.

## Page size and guides

The <span class="tn-icon bx bx-dots-vertical-rounded"></span> menu at the top sets the page size: a square or a tall page, alone or as a spread of two. Every page has a bleed of 1/8 inch around it. The red line shows where the page is cut, and the dashed line the area to keep faces and text in. The guides are never part of an exported picture.

## Pencil and palm

_Drawing settings..._ in the <span class="tn-icon bx bx-dots-vertical-rounded"></span> menu adapts the note to your hand. The settings apply to the device they are changed on.

*   _Pencil pressure_ sets how hard you have to press.
*   _Palm protection_ sets how long touches are ignored after the pencil leaves the page. Choose _Long_ if your palm moves the page or presses buttons.
*   _Steady line_ smooths the line. A higher value makes the line follow the pencil a little later.
*   _Draw with a finger_ lets one finger draw. Two fingers then move and zoom the page.
*   _Pencil check_ shows what the note received from the last stroke, which tells whether pressure and tilt work.

## Importing

Select _Import..._ in the <span class="tn-icon bx bx-dots-vertical-rounded"></span> menu, or drop a file on the page. The content can be added to the drawing or can replace it.

| File | Result |
| --- | --- |
| Drawing file (`.triliumart`, or `.json` from the sketchpad) | Every layer, brush stroke and shape, still editable. |
| SVG, such as from Adobe Illustrator | Layers of shapes and lines to reshape and recolor. A file that uses text, effects or clipping comes in as a picture instead. |
| PNG or JPEG | A picture on a layer of its own, to move and resize. |

To make a new note from a drawing file, import the file into the note tree like any other (see <a class="reference-link" href="../Basic%20Concepts%20and%20Features/Import%20%26%20Export.md">Import &amp; Export</a>).

## Exporting

Select _Export..._ in the <span class="tn-icon bx bx-dots-vertical-rounded"></span> menu, pick a format, and press _Save file_ once the file is ready.

*   _PNG with bleed_ is the page at 300 dpi, for a printer or a layout app.
*   _PNG cut to the page_ leaves the bleed out, for sharing.
*   _SVG_ has shapes for Adobe Illustrator, in flat color without the texture of the paint.
*   _Drawing file_ keeps everything, including imported pictures, to import again later.