---
name: record-browser-demo
description: Record and edit visible browser product demos into concise MP4s. Use when asked to capture a Playwright or browser workflow, follow deployments across tabs, paste masked secrets safely, or remove idle time without omitting workflow stages.
---

# Record Browser Demo

Produce a visible, end-to-end browser recording, then compress pauses aggressively while keeping every meaningful action and state transition in order.

## Record the workflow

1. Inspect the open tabs and current page before interacting. Reuse the page the user prepared when possible.
2. Create a unique directory under `.context/recordings/`. Keep frames, contact sheets, and videos there so they remain gitignored.
3. Confirm `ffmpeg` and `ffprobe` are available.
4. Capture the visible browser at about 4 frames per second as sequential JPEGs. A practical loop is:

```javascript
for (let frame = startFrame; !page.isClosed(); frame++) {
  await page.screenshot({
    path: `${recordingDir}/frame-${String(frame).padStart(6, "0")}.jpg`,
    type: "jpeg",
    quality: 78,
  });
  await page.waitForTimeout(250);
}
```

5. Perform the workflow with deliberate clicks and typing. Keep the headed browser visible when the user wants to watch.
6. Poll long-running deployment or generation states every 20–30 seconds. Let the recorder capture each state; compress the wait during editing.
7. End on the completed result and hold it long enough to remain visible in the final cut.

## Keep capture continuous across tabs

Navigation within one page needs no special handling. When an action opens a new tab:

1. Switch automation to the new page.
2. Stop the old capture loop with an explicit stop flag when the browser tool supports shared state. Otherwise, close the old page only after confirming it is no longer needed.
3. Find the highest existing frame number.
4. Resume capture on the new page at the next number.

Maintain one contiguous frame sequence. Do not start again at frame zero or overwrite earlier frames.

## Paste secrets without exposing them

Only enter secrets into password-style inputs that visibly render dots or bullets.

When direct clipboard paste is unreliable, bridge the macOS clipboard into the browser without printing it:

1. Start a one-shot HTTP server bound to `127.0.0.1`.
2. Have the server read `pbpaste` into memory and return it for exactly one request.
3. Fetch the value with the browser page's request client and fill the password input.
4. Close the server immediately.
5. Validate only non-secret properties such as non-empty status, approximate length, and absence of surrounding whitespace.

Never print the clipboard, include it in a command argument, save it to disk, or place it in a filename. After filling a secret, do not take accessibility snapshots or inspect value-bearing DOM properties; browser tooling may expose password values in its output. Verify visually from the masked field or check only the input type and value length.

If the clipboard content is implausible, clear the field and stop before submitting.

## Encode the full recording

Create an uncut source video before editing:

```bash
ffmpeg -framerate 4 -i frame-%06d.jpg \
	-c:v libx264 -crf 22 -pix_fmt yuv420p -movflags +faststart full.mp4
```

Preserve `full.mp4`. Write the edited result to a separate `*-cut.mp4` file.

## Cut empty time aggressively

Map the video before choosing cut points:

```bash
ffmpeg -i full.mp4 -vf "freezedetect=n=-50dB:d=1.5" -an -f null -
ffmpeg -i full.mp4 -vf "fps=1/10,scale=480:-1,tile=7x6" \
	-frames:v 1 overview.jpg
```

Use freeze detection as a hint, then inspect the overview or sample frames around every action. Divide the entire source timeline into contiguous segments so nothing is actually omitted.

Apply stronger acceleration where less happens:

- Static waits: roughly 40–90x.
- Build or deployment progress: roughly 8–20x.
- Setup clicks and navigation: roughly 3–8x.
- Prompt typing: roughly 3x.
- Image-generation wait: roughly 6–12x.
- Final result: normal speed for about three seconds.

Use `trim` and `setpts` for each segment, then concatenate every segment in order:

```text
[0:v]trim=start=A:end=B,setpts=(PTS-STARTPTS)/SPEED[v0];
[0:v]trim=start=B:end=C,setpts=(PTS-STARTPTS)/SPEED[v1];
[v0][v1]concat=n=2:v=1:a=0,fps=30,format=yuv420p[v]
```

Choose boundaries just before visible actions so clicks, navigation, status changes, typing, submission, and the final result remain understandable. Fast motion and apparent jumps are acceptable when the user asks for a drastic cut; missing steps are not.

## Verify and hand off

1. Use `ffprobe` to confirm duration, H.264 video, and a broadly compatible pixel format.
2. Generate a final contact sheet and verify every workflow stage appears in order.
3. Open or inspect the final video before reporting completion.
4. Remove temporary frames and diagnostic contact sheets only after the source and final MP4s are verified. Keep the full source unless the user asks to discard it.
5. Return a clickable path to the cut video and report its duration. Never include secret material in the handoff.
