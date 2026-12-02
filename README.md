# Nonogram solver

This single-file Node.js entry solves the ten clue grids in the make.fun “Build the best nonogram solver” bounty.

For each line, a dynamic program counts legal block placements and how many cover each cell. The solver fills cells where every placement agrees, then revisits the crossing lines. It caches these counts by the line’s exact cell mask.

When propagation stalls, weighted placement counts from the rows and columns guide guesses. A contradiction identifies a set of assignments that cannot coexist. The solver learns that constraint and jumps back to the decision it can change. A second pass can use the remaining work budget to reconsider a hard puzzle, estimating two adjacent rows together.

Puzzles run in increasing order of area and share limits on search decisions and computation. At a cutoff the output uses the most complete grid reached at a propagation fixed point, with unknown cells written as dots.

## Local run

Use Node 22.18 or later. From the repository root, set `KIT` to the unpacked competition kit and run the solver and official scorer.

```sh
KIT=/path/to/nonogram-solver-01-run-20261202-kit
RUN=$(mktemp -d)
MAKEFUN_INPUT_DIR="$KIT/practice/input" MAKEFUN_OUTPUT_DIR="$RUN/out" node main.ts
MAKEFUN_REFERENCE_DIR="$KIT/practice/reference" MAKEFUN_OUTPUT_DIR="$RUN/out" \
  MAKEFUN_SCORES_DIR="$RUN/scores" node "$KIT/program/scorer/score.ts"
cat "$RUN/scores/scores.json"
```

In the grader, `node /bot/main.ts` reads `/input/i001/puzzle.txt` through `/input/i010/puzzle.txt` and writes the corresponding `/output/<id>/solution.txt` files.
