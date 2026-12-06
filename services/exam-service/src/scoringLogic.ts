export type QuestionKey = { acceptedAnswers: string[]; dropped: boolean };
export type KeyQuestionChange = { questionNumber: number; reason: string };
export type QuestionMarkChange = {
  questionNumber: number;
  answer: string | null;
  previousAward: number;
  newAward: number;
  delta: number;
  reason: string;
};
export type RawScore = { rawMarks: number; correctCount: number; wrongCount: number; blankCount: number; droppedCount: number };

export function validateAnswerKey(questions: QuestionKey[]) {
  if (questions.length !== 150) throw new Error("An answer key must contain exactly 150 questions.");
  questions.forEach((question, index) => {
    if (!question || typeof question.dropped !== "boolean" || !Array.isArray(question.acceptedAnswers)) throw new Error(`Question ${index + 1} has an invalid answer-key shape.`);
    if (question.acceptedAnswers.some((answer) => typeof answer !== "string" || answer.trim().length === 0 || answer.length > 12)) throw new Error(`Question ${index + 1} contains an invalid accepted answer.`);
    if (new Set(question.acceptedAnswers).size !== question.acceptedAnswers.length) throw new Error(`Question ${index + 1} repeats an accepted answer.`);
    if (!question.dropped && question.acceptedAnswers.length === 0) throw new Error(`Question ${index + 1} needs at least one accepted answer.`);
  });
}

export function calculateRawScore(answers: (string | null)[], questions: QuestionKey[]): RawScore {
  if (answers.length !== 150 || questions.length !== 150) throw new Error("Scoring requires exactly 150 answers and 150 key entries.");
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedCount = 0;
  for (let index = 0; index < questions.length; index++) {
    const question = questions[index]!;
    const answer = answers[index];
    if (question.dropped) {
      rawMarks += 1;
      droppedCount++;
    } else if (answer === null || answer === "") {
      blankCount++;
    } else if (question.acceptedAnswers.includes(answer)) {
      rawMarks += 1;
      correctCount++;
    } else {
      rawMarks -= 0.25;
      wrongCount++;
    }
  }
  return { rawMarks: round2(rawMarks), correctCount, wrongCount, blankCount, droppedCount };
}

export function compareKeyAwards(answers: (string | null)[], previous: QuestionKey[], current: QuestionKey[], changes: KeyQuestionChange[]): QuestionMarkChange[] {
  if (answers.length !== 150 || previous.length !== 150 || current.length !== 150) throw new Error("Key comparison requires 150 answers and both 150-question keys.");
  const reasons = new Map(changes.map((change) => [change.questionNumber, change.reason]));
  const result: QuestionMarkChange[] = [];
  for (let index = 0; index < 150; index++) {
    const answer = answers[index] ?? null;
    const before = award(answer, previous[index]!);
    const after = award(answer, current[index]!);
    if (before !== after) result.push({ questionNumber: index + 1, answer, previousAward: before, newAward: after, delta: round2(after - before), reason: reasons.get(index + 1) ?? "Answer key revision." });
  }
  return result;
}

function award(answer: string | null, key: QuestionKey) {
  if (key.dropped) return 1;
  if (answer === null || answer === "") return 0;
  return key.acceptedAnswers.includes(answer) ? 1 : -0.25;
}

export function round2(value: number) { return Math.round((value + Number.EPSILON) * 100) / 100; }
