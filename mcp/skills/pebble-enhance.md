# AI Enhance — improving a photo with `enhance_photo`

> Use when: the user wants a photo's background, light, clothing or mood changed, or cleaned up, with AI.

`enhance_photo` works like any other tool: you give it a photo and a prompt, another
AI makes the picture, Pebble puts the real faces back and returns a preview. Nothing
changes in the album until you accept it with `enhance_decide`.

## When to use it
- The user asks for it, or the problem can't be solved otherwise: a distracting
  background, ugly light, an unsuitable setting.
- **Not** for brightness, contrast, warmth or black-and-white: use `update_image`
  effects. They are instant, free and keep full resolution.
- **Not** to "sharpen" a small photo for print. It does not add real detail.
- Each picture usually takes 1–3 minutes and counts towards a limit per run. Choose the one
  or two photos that matter most; don't enhance a whole album unless told to.

## Steps
1. `view_image`: who is in it, where they look, what must stay.
2. `enhance_photo {filename, prompt}`.
3. **Look at the preview and the face sheet**, and read the numbers. They arrive with the
   result, so decide in your NEXT reply; accepting in the same reply is refused.
4. Decide:
   - good → `enhance_decide {filename, version, decision:"accept"}`, then
     `render_page` to see it in place;
   - nearly → `enhance_photo` again with `refine: <version>` and ONE correction;
   - wrong after two tries → `decision:"reject"`, keep the original, tell the user why.
5. In your summary, name each photo you enhanced and the page it is on.

## Writing the prompt
Say what changes, then what must not:
> Replace the cluttered hall behind them with a softly blurred church interior, warm
> window light from the left. Keep all five people, their faces, hair, clothes, poses
> and positions exactly as they are. Same framing and crop. Realistic photo.

- Count the people and describe the pose ("three-quarter view to the left").
- One change per prompt. Background and light together is fine; new clothes as well is not.
- Match the album: same mood, light direction and colour as the photos beside it.
- Never ask for a different age, body, skin tone or face. Never add or remove a
  person unless the user asked for exactly that.

## Accept only if
- the same number of people, all recognisable, with natural hands;
- pose, head direction and framing match the original (the tool gives a hint);
- no seam, halo or colour step around the faces on the face sheet;
- no invented text, logos or religious details that are wrong for the occasion;
- **print DPI is at least 150** where the photo is used. AI pictures are usually
  2048 px or less, so they suit small and medium frames. If the original would print
  well and the AI version would not, tell the user before using it large.

## Good to know
- The original is never changed. `decision:"original"` goes back to it (no version needed),
  and the user can switch Original / AI per photo in the app.
- If the user chose a version by hand, the tool refuses. Ask first; use `force:true` only
  after they say yes.
- If it says no image provider is set up, tell the user: AI settings → Image generation.
- If it times out, don't repeat it at once; carry on with other work and report it.
