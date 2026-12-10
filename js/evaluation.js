/**
 * Marking & Evaluation Engine
 * - Auto-evaluates MCQs (full marks if correct, 0 if incorrect/unattempted)
 * - Never auto-fails subjective or coding questions
 * - Keeps pending subjective/coding marks strictly separate from evaluated scores
 * - Supports configurable max marks, manual side-by-side grading, and optional keyword self-check helper
 */

export function getEffectiveMaxMarks(question, answerRecord, settings) {
  if (answerRecord && typeof answerRecord.maxMarks === "number" && answerRecord.maxMarks > 0) {
    return answerRecord.maxMarks;
  }
  if (typeof question.customMaxMarks === "number" && question.customMaxMarks > 0) {
    return question.customMaxMarks;
  }
  if (settings && settings.defaultMarks && typeof settings.defaultMarks[question.inputMode] === "number") {
    return settings.defaultMarks[question.inputMode];
  }
  return question.defaultMarks || 1;
}

export function isQuestionAttempted(answerRecord) {
  if (!answerRecord) return false;
  if (answerRecord.answer === null || answerRecord.answer === undefined) return false;
  return String(answerRecord.answer).trim().length > 0;
}

/**
 * Evaluate a single question answer automatically (for MCQs) or mark pending (for subjective/coding).
 */
export function evaluateAnswerOnSubmit(question, answerRecord, settings) {
  const maxMarks = getEffectiveMaxMarks(question, answerRecord, settings);
  const attempted = isQuestionAttempted(answerRecord);
  const now = new Date().toISOString();

  if (!attempted) {
    return {
      ...(answerRecord || {}),
      questionId: question.id,
      topicId: question.topicId,
      topicName: question.topicName,
      questionNumber: question.questionNumber,
      questionType: question.questionType,
      inputMode: question.inputMode,
      answer: "",
      status: answerRecord?.status === "marked_review" ? "marked_review" : (answerRecord?.status || "not_answered"),
      maxMarks,
      marksObtained: 0,
      evaluationStatus: "unattempted",
      feedback: answerRecord?.feedback || "",
      markedForRevision: Boolean(answerRecord?.markedForRevision),
      timestamp: answerRecord?.timestamp || now
    };
  }

  if (question.inputMode === "mcq") {
    const selected = String(answerRecord.answer).trim().toLowerCase();
    const isCorrect = selected === String(question.correctOption || "").trim().toLowerCase();
    return {
      ...answerRecord,
      maxMarks,
      marksObtained: isCorrect ? maxMarks : 0,
      evaluationStatus: isCorrect ? "correct" : "incorrect",
      feedback: isCorrect
        ? "Auto-graded: Correct option selected."
        : `Auto-graded: Selected (${selected}), correct answer is (${question.correctOption}).`,
      timestamp: answerRecord.timestamp || now
    };
  }

  // Subjective & Java Coding: preserve any previously evaluated marks if answer hasn't changed,
  // otherwise set to pending so it is never wrongly marked incorrect.
  const prevStatus = answerRecord.evaluationStatus;
  const alreadyEvaluated =
    answerRecord.evaluatedAnswerSnapshot === answerRecord.answer &&
    ["correct", "partially_correct", "incorrect"].includes(prevStatus);

  if (alreadyEvaluated) {
    return {
      ...answerRecord,
      maxMarks
    };
  }

  return {
    ...answerRecord,
    maxMarks,
    marksObtained: 0,
    evaluationStatus: "pending",
    feedback: answerRecord.feedback || "Pending manual evaluation against reference answer.",
    timestamp: answerRecord.timestamp || now
  };
}

/**
 * Apply manual evaluation to a subjective or coding answer.
 */
export function buildManualEvaluationRecord(question, existingRecord, {
  maxMarks,
  marksObtained,
  evaluationStatus,
  feedback,
  markedForRevision
}) {
  const validMax = Math.max(0.5, Number(maxMarks) || question.defaultMarks || 1);
  let validObtained = Math.max(0, Math.min(validMax, Number(marksObtained) || 0));

  if (evaluationStatus === "correct" && (marksObtained === undefined || marksObtained === null || marksObtained === "")) {
    validObtained = validMax;
  } else if (evaluationStatus === "incorrect") {
    validObtained = 0;
  }

  return {
    ...(existingRecord || {}),
    questionId: question.id,
    topicId: question.topicId,
    topicName: question.topicName,
    questionNumber: question.questionNumber,
    questionType: question.questionType,
    inputMode: question.inputMode,
    answer: existingRecord?.answer || "",
    status: isQuestionAttempted(existingRecord) ? "answered" : (existingRecord?.status || "not_answered"),
    maxMarks: validMax,
    marksObtained: validObtained,
    evaluationStatus,
    feedback: (feedback || "").trim(),
    markedForRevision: Boolean(markedForRevision),
    evaluatedAnswerSnapshot: existingRecord?.answer || "",
    evaluatedAt: new Date().toISOString(),
    timestamp: existingRecord?.timestamp || new Date().toISOString()
  };
}

/**
 * Optional AI-free heuristic keyword & structure comparison helper for subjective/coding self-review.
 * Gives the learner an objective checklist of reference concepts present/missing in their answer.
 */
export function analyzeAnswerKeywords(question, userAnswer) {
  const userText = (userAnswer || "").toLowerCase();
  const refText = (question.correctAnswer || "").toLowerCase();

  if (!userText.trim()) {
    return { matched: [], missing: [], coveragePercent: 0 };
  }

  const stopWords = new Set([
    "public", "class", "static", "void", "main", "string", "args", "system",
    "println", "print", "import", "java", "util", "return", "the", "and",
    "for", "with", "that", "this", "from", "into", "when", "only", "used",
    "are", "can", "not", "all", "one", "two", "new", "int", "double", "boolean"
  ]);

  const tokenRegex = question.inputMode === "code"
    ? /[a-zA-Z_][a-zA-Z0-9_]{2,}/g
    : /[a-zA-Z][a-zA-Z0-9_()-]{3,}/g;

  const refTokens = Array.from(new Set((refText.match(tokenRegex) || [])
    .filter((w) => !stopWords.has(w))));

  const topKeywords = refTokens.slice(0, 12);
  const matched = [];
  const missing = [];

  for (const kw of topKeywords) {
    if (userText.includes(kw)) {
      matched.push(kw);
    } else {
      missing.push(kw);
    }
  }

  const coveragePercent = topKeywords.length > 0
    ? Math.round((matched.length / topKeywords.length) * 100)
    : 0;

  return { matched, missing, coveragePercent };
}

/**
 * Compute comprehensive topic-level and global metrics.
 * Strictly separates Attempt Percentage from Score Percentage,
 * and keeps Pending subjective/coding questions separate from evaluated scores.
 */
export function computeMetrics(topics, questions, answersMap, attempts, settings) {
  const topicStatsMap = new Map();

  for (const t of topics) {
    topicStatsMap.set(t.id, {
      topicId: t.id,
      topicNumber: t.topicNumber,
      topicName: t.name,
      pageRange: t.pageRange,
      totalQuestions: 0,
      attemptedCount: 0,
      remainingCount: 0,
      correctCount: 0,
      partiallyCorrectCount: 0,
      incorrectCount: 0,
      pendingCount: 0,
      unattemptedCount: 0,
      revisionCount: 0,
      totalMaxMarks: 0,
      evaluatedMaxMarks: 0,
      pendingMaxMarks: 0,
      marksObtained: 0,
      attemptPercentage: 0,
      scorePercentage: 0,         // (marksObtained / totalMaxMarks) * 100
      evaluatedScorePercentage: null, // (marksObtained / evaluatedMaxMarks) * 100 when evaluatedMaxMarks > 0
      completionStatus: "Not Started",
      lastAttemptDate: null,
      bestScore: null,
      latestScore: null
    });
  }

  for (const q of questions) {
    const tStat = topicStatsMap.get(q.topicId);
    if (!tStat) continue;

    const ans = answersMap.get(q.id);
    const maxMarks = getEffectiveMaxMarks(q, ans, settings);
    const attempted = isQuestionAttempted(ans);
    const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");

    tStat.totalQuestions++;
    tStat.totalMaxMarks += maxMarks;

    if (ans?.markedForRevision) {
      tStat.revisionCount++;
    }

    if (attempted) {
      tStat.attemptedCount++;
      if (evalStatus === "correct") {
        tStat.correctCount++;
        tStat.evaluatedMaxMarks += maxMarks;
        tStat.marksObtained += Number(ans.marksObtained ?? maxMarks);
      } else if (evalStatus === "partially_correct") {
        tStat.partiallyCorrectCount++;
        tStat.evaluatedMaxMarks += maxMarks;
        tStat.marksObtained += Number(ans.marksObtained ?? 0);
      } else if (evalStatus === "incorrect") {
        tStat.incorrectCount++;
        tStat.evaluatedMaxMarks += maxMarks;
        tStat.marksObtained += Number(ans.marksObtained ?? 0);
      } else {
        // Pending evaluation — do NOT count toward evaluated marks!
        tStat.pendingCount++;
        tStat.pendingMaxMarks += maxMarks;
      }
    } else {
      tStat.remainingCount++;
      tStat.unattemptedCount++;
    }
  }

  // Attach attempt history stats per topic
  const attemptsByTopic = new Map();
  for (const att of attempts) {
    if (!attemptsByTopic.has(att.topicId)) {
      attemptsByTopic.set(att.topicId, []);
    }
    attemptsByTopic.get(att.topicId).push(att);
  }

  let completedTopics = 0;
  let incompleteTopics = 0;

  const topicStats = [];
  for (const tStat of topicStatsMap.values()) {
    tStat.attemptPercentage = tStat.totalQuestions > 0
      ? round2((tStat.attemptedCount / tStat.totalQuestions) * 100)
      : 0;
    tStat.scorePercentage = tStat.totalMaxMarks > 0
      ? round2((tStat.marksObtained / tStat.totalMaxMarks) * 100)
      : 0;
    tStat.evaluatedScorePercentage = tStat.evaluatedMaxMarks > 0
      ? round2((tStat.marksObtained / tStat.evaluatedMaxMarks) * 100)
      : null;

    if (tStat.attemptedCount === 0) {
      tStat.completionStatus = "Not Started";
      incompleteTopics++;
    } else if (tStat.attemptedCount >= tStat.totalQuestions) {
      tStat.completionStatus = "Completed";
      completedTopics++;
    } else {
      tStat.completionStatus = "In Progress";
      incompleteTopics++;
    }

    const tAttempts = (attemptsByTopic.get(tStat.topicId) || [])
      .slice()
      .sort((a, b) => new Date(b.endTime || b.startTime) - new Date(a.endTime || a.startTime));

    if (tAttempts.length > 0) {
      tStat.lastAttemptDate = tAttempts[0].endTime || tAttempts[0].startTime;
      tStat.latestScore = tAttempts[0].evaluatedScorePercentage ?? tAttempts[0].scorePercentage;
      const scores = tAttempts.map((a) => a.evaluatedScorePercentage ?? a.scorePercentage ?? 0);
      tStat.bestScore = Math.max(...scores);
    }

    topicStats.push(tStat);
  }

  topicStats.sort((a, b) => a.topicNumber - b.topicNumber);

  // Global Dashboard totals
  const totalTopics = topicStats.length;
  const totalQuestions = questions.length;
  const totalTestsAttempted = attempts.length;
  const totalQuestionsAttempted = topicStats.reduce((s, t) => s + t.attemptedCount, 0);
  const correctAnswers = topicStats.reduce((s, t) => s + t.correctCount, 0);
  const partiallyCorrectAnswers = topicStats.reduce((s, t) => s + t.partiallyCorrectCount, 0);
  const incorrectAnswers = topicStats.reduce((s, t) => s + t.incorrectCount, 0);
  const pendingQuestions = topicStats.reduce((s, t) => s + t.pendingCount, 0);
  const unattemptedQuestions = totalQuestions - totalQuestionsAttempted;

  const totalMaxMarks = topicStats.reduce((s, t) => s + t.totalMaxMarks, 0);
  const evaluatedMaxMarks = topicStats.reduce((s, t) => s + t.evaluatedMaxMarks, 0);
  const pendingMaxMarks = topicStats.reduce((s, t) => s + t.pendingMaxMarks, 0);
  const totalMarksObtained = topicStats.reduce((s, t) => s + t.marksObtained, 0);

  // Accuracy across evaluated questions (marks-based and count-based)
  const evaluatedCount = correctAnswers + partiallyCorrectAnswers + incorrectAnswers;
  const overallAccuracyPercentage = evaluatedMaxMarks > 0
    ? round2((totalMarksObtained / evaluatedMaxMarks) * 100)
    : 0;

  const overallScorePercentage = totalMaxMarks > 0
    ? round2((totalMarksObtained / totalMaxMarks) * 100)
    : 0;

  const overallAttemptPercentage = totalQuestions > 0
    ? round2((totalQuestionsAttempted / totalQuestions) * 100)
    : 0;

  const evaluatedAttempts = attempts.filter((a) => (a.evaluatedMaxMarks || 0) > 0);
  const averageTestScore = evaluatedAttempts.length > 0
    ? round2(
        evaluatedAttempts.reduce(
          (s, a) => s + (a.evaluatedScorePercentage ?? a.scorePercentage ?? 0),
          0
        ) / evaluatedAttempts.length
      )
    : 0;

  // Weak & Strong topics strictly based on actual evaluated scores (topics with evaluated questions > 0)
  const evaluatedTopics = topicStats
    .filter((t) => t.evaluatedMaxMarks > 0)
    .slice();

  const strongTopics = evaluatedTopics
    .filter((t) => t.evaluatedScorePercentage >= 70)
    .sort((a, b) => b.evaluatedScorePercentage - a.evaluatedScorePercentage);

  const weakTopics = evaluatedTopics
    .filter((t) => t.evaluatedScorePercentage < 70)
    .sort((a, b) => a.evaluatedScorePercentage - b.evaluatedScorePercentage);

  return {
    global: {
      totalTopics,
      totalQuestions,
      totalTestsAttempted,
      totalQuestionsAttempted,
      unattemptedQuestions,
      correctAnswers,
      partiallyCorrectAnswers,
      incorrectAnswers,
      pendingQuestions,
      evaluatedCount,
      overallAccuracyPercentage,
      overallScorePercentage,
      overallAttemptPercentage,
      averageTestScore,
      completedTopics,
      incompleteTopics,
      totalMaxMarks,
      evaluatedMaxMarks,
      pendingMaxMarks,
      totalMarksObtained
    },
    topicStats,
    strongTopics,
    weakTopics
  };
}

export function round2(val) {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}
