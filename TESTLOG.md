# Test log — nonogram-solver-1202 (parent-verified)

Solver: single-file `main.ts` (26,350 bytes, sha256
`9d4b35d7245930226b3a85d15a7c990231ec8a8d69389a4e0a1a240bf37399be`).
Line solver (bitmask/DP placement enumeration + propagation to fixed
point) + backtracking search with clause learning and belief-guided
branching; work budgeted by node/work counts per puzzle, never by the
wall clock. No clock reads, no randomness, no network, no subprocess.

## Practice set (kit, `practice/input`) — parent re-ran the final main.ts
- Run 1: 3.88 s; run 2: 4.02 s (single CPU via `taskset -c 0`, 60 s cap)
- Score: **1,000,000, 10/10** — every instance 1,000 points, every clue
  satisfied (kit checker `program/scorer/checker/check.mjs`)
- Determinism: `diff -rq` of the two output trees — identical

## Fresh sets drawn with the kit generator (Codex runs, scores.json kept)
- fresh-1: 1,000,000, 10/10, 3.78 s
- fresh-2: 1,000,000, 10/10, 4.93 s
- fresh-3: 1,000,000, 10/10, 7.35 s (parent re-ran final main.ts: 7.74 s,
  1,000,000, 10/10)
- Determinism re-checked by Codex: integrated vs final runs identical
  on all four sets

## House baseline line-guess 1.0.0 (kit) on the practice set
- Score: **200,000** (only i001, i003 solved) — our solver beats it by
  800,000 points

## Adversarial stress set (same difficult 60x65 puzzle in all four large slots)
- Wall 8.63 s, peak RSS 217 MB, 10 format-valid answers
- Score 600,000 (6/10): the repeated hard puzzle unsolved in all four
  copies. Deliberately harder than a real draw (a scored set draws four
  different large puzzles); all three fresh random draws solve 10/10.

## Unit checks (Codex)
- Line-solver unit tests: 93,642 checks passed
- 900 small satisfiable puzzles (4–10 per side), independently checked:
  all solved

## Notes
- Codex (Astra max) hit its usage limit at the end of the build
  ("You've hit your usage limit... try again at 5:00 PM") before
  writing this log; the final verification above was re-run by the
  parent agent with the final `main.ts`.
- `grade-local` with `--driver docker` was not run: no docker daemon
  on this machine. The scorer used here is the kit's own checker, the
  same code the server grades with.
- Repo size at submit: ~29 KB total (main.ts + LICENSE + README.md),
  far under the 1 MiB cap.
