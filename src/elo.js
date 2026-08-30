// Minimal Elo-style rating helpers.

export const DEFAULT_RATING = 1000;
export const K_FACTOR = 24;

export function expectedScore(ratingA, ratingB) {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

export function updateElo(ratingA, ratingB, actualScoreA, k = K_FACTOR) {
  return ratingA + k * (actualScoreA - expectedScore(ratingA, ratingB));
}

// winner: 1 | 2 | null(draw), from the perspective of "bot A is player 1".
export function scoreFromWinner(winner, isPlayerOne) {
  if (winner === null) return 0.5;
  const won = isPlayerOne ? winner === 1 : winner === 2;
  return won ? 1 : 0;
}
