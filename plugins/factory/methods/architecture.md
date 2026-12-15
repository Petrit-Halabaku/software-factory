<!-- Adapted from pstack architect (cursor/plugins pstack @0a7e681e52d4). Used only when pstack is not installed; with pstack installed, Read its SKILL.md instead. -->
- Before planning code, trace every system the change touches.
- Sketch two different shapes (types, signatures, module boundaries) and pick the one where each piece of state has one owner and callers need to know least. Record the one you rejected and why.
- If the plan keeps needing workarounds, redesign rather than patch.
