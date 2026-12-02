// The game: two players take turns placing stones on a 15 x 15 board. X moves first. A line of five or more of
// your stones in a row, across, down, or on either diagonal, wins. A full board with no line is a draw.

export const SIZE = 15;
const DIRECTIONS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

export const emptyBoard = () => Array.from({ length: SIZE }, () => ".".repeat(SIZE));

const inside = (r, c) => r >= 0 && r < SIZE && c >= 0 && c < SIZE;

/** How many of `stone` run from (r, c) in direction (dr, dc), not counting (r, c). */
function run(board, r, c, dr, dc, stone) {
  let n = 0;
  for (let i = r + dr, j = c + dc; inside(i, j) && board[i][j] === stone; i += dr, j += dc) n++;
  return n;
}

/** Whether the stone just placed at (r, c) completes a line of five or more. */
export function wins(board, r, c) {
  const stone = board[r][c];
  return DIRECTIONS.some(([dr, dc]) => 1 + run(board, r, c, dr, dc, stone) + run(board, r, c, -dr, -dc, stone) >= 5);
}

export const isFull = (board) => board.every((row) => !row.includes("."));

export function place(board, r, c, stone) {
  return board.map((row, i) => (i === r ? row.slice(0, c) + stone + row.slice(c + 1) : row));
}
