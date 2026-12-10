/**
 * CBT Examination Engine
 * - Manages exam session lifecycle, countdown timer, question palette states,
 *   immediate IndexedDB auto-save, restoration on page reload, and test submission.
 */

import { db } from "./database.js";
import {
  evaluateAnswerOnSubmit,
  getEffectiveMaxMarks,
  isQuestionAttempted,
  round2
} from "./evaluation.js";

export class ExamEngine {
  constructor(callbacks) {
    this.callbacks = callbacks; // { onTick, onPaletteUpdate, onAutoSubmit, onSaveState }
    this.session = null;
    this.questions = [];
    this.answersMap = new Map();
    this.settings = null;
    this.timerHandle = null;
    this.isSubmitting = false;
  }

  getRecommendedDurationSeconds(questionsList, settings) {
    let mins = 0;
    for (const q of questionsList) {
      if (q.inputMode === "mcq") mins += settings.minutesPerMcq ?? 1;
      else if (q.inputMode === "code") mins += settings.minutesPerCode ?? 8;
      else mins += settings.minutesPerSubjective ?? 4;
    }
    return Math.max(60, Math.round(mins * 60));
  }

  async startExam({
    topicId,
    topicName,
    sectionFilter = "ALL",
    mode = "standard",
    questionsList,
    answersMap,
    settings,
    durationMinutes = null,
    resumeMode = "continue"
  }) {
    this.stopTimer();
    this.isSubmitting = false;
    this.questions = questionsList;
    this.answersMap = answersMap;
    this.settings = settings;

    if (!this.questions.length) {
      throw new Error("No questions match the selected topic/filter.");
    }

    const totalDurationSeconds = durationMinutes && durationMinutes > 0
      ? Math.round(durationMinutes * 60)
      : this.getRecommendedDurationSeconds(this.questions, settings);

    const statusMap = {};
    let startIndex = 0;

    this.questions.forEach((q, idx) => {
      const existing = this.answersMap.get(q.id);
      if (resumeMode === "continue" && existing && isQuestionAttempted(existing)) {
        statusMap[q.id] = existing.status === "marked_review" ? "marked_review" : "answered";
      } else {
        statusMap[q.id] = "not_visited";
      }
    });

    if (resumeMode === "continue") {
      const firstUnanswered = this.questions.findIndex((q) => statusMap[q.id] === "not_visited");
      startIndex = firstUnanswered >= 0 ? firstUnanswered : 0;
    }

    // Mark the starting question as visited (red if not already answered/marked)
    const firstQ = this.questions[startIndex];
    if (statusMap[firstQ.id] === "not_visited") {
      statusMap[firstQ.id] = "not_answered";
    }

    const now = new Date().toISOString();
    this.session = {
      testId: `TEST-${Date.now()}`,
      topicId,
      topicName,
      sectionFilter,
      mode,
      questionIds: this.questions.map((q) => q.id),
      currentIndex: startIndex,
      totalDurationSeconds,
      remainingSeconds: totalDurationSeconds,
      startTime: now,
      lastTickAt: Date.now(),
      statusMap,
      paused: false
    };

    await db.saveActiveExam(this.session);
    this.startTimer();
    return this.session;
  }

  async restoreSession(session, allQuestions, answersMap, settings) {
    this.stopTimer();
    this.isSubmitting = false;
    const qLookup = new Map(allQuestions.map((q) => [q.id, q]));
    const restoredQuestions = session.questionIds.map((id) => qLookup.get(id)).filter(Boolean);

    if (!restoredQuestions.length) {
      await db.clearActiveExam();
      return null;
    }

    this.questions = restoredQuestions;
    this.answersMap = answersMap;
    this.settings = settings;

    // Account for elapsed time while page was closed/refreshed (unless paused)
    if (!session.paused && session.lastTickAt) {
      const elapsedSec = Math.floor((Date.now() - session.lastTickAt) / 1000);
      session.remainingSeconds = Math.max(0, session.remainingSeconds - Math.max(0, elapsedSec));
    }
    session.lastTickAt = Date.now();
    this.session = session;
    await db.saveActiveExam(this.session);

    if (this.session.remainingSeconds <= 0) {
      await this.submitExam(true);
      return null;
    }

    this.startTimer();
    return this.session;
  }

  startTimer() {
    this.stopTimer();
    if (!this.session) return;
    this.timerHandle = setInterval(async () => {
      if (!this.session || this.session.paused || this.isSubmitting) return;
      this.session.remainingSeconds = Math.max(0, this.session.remainingSeconds - 1);
      this.session.lastTickAt = Date.now();
      if (this.callbacks?.onTick) {
        this.callbacks.onTick(this.session.remainingSeconds, this.session.totalDurationSeconds);
      }
      // Persist timer periodically every 5 seconds
      if (this.session.remainingSeconds % 5 === 0 || this.session.remainingSeconds <= 10) {
        await db.saveActiveExam(this.session);
      }
      if (this.session.remainingSeconds <= 0) {
        this.stopTimer();
        if (this.callbacks?.onAutoSubmit) {
          await this.callbacks.onAutoSubmit();
        }
      }
    }, 1000);
  }

  stopTimer() {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  async togglePause() {
    if (!this.session) return false;
    this.session.paused = !this.session.paused;
    this.session.lastTickAt = Date.now();
    await db.saveActiveExam(this.session);
    return this.session.paused;
  }

  getCurrentQuestion() {
    if (!this.session) return null;
    return this.questions[this.session.currentIndex] || null;
  }

  getCurrentAnswerRecord() {
    const q = this.getCurrentQuestion();
    if (!q) return null;
    return this.answersMap.get(q.id) || null;
  }

  /**
   * Immediately save answer to IndexedDB whenever user selects an option or types.
   */
  async saveCurrentAnswer(rawValue, explicitStatus = null) {
    const q = this.getCurrentQuestion();
    if (!q || !this.session) return null;

    const existing = this.answersMap.get(q.id);
    const maxMarks = getEffectiveMaxMarks(q, existing, this.settings);
    const hasValue = rawValue !== null && rawValue !== undefined && String(rawValue).trim().length > 0;

    let paletteStatus = explicitStatus;
    if (!paletteStatus) {
      if (this.session.statusMap[q.id] === "marked_review") {
        paletteStatus = "marked_review";
      } else {
        paletteStatus = hasValue ? "answered" : "not_answered";
      }
    }

    this.session.statusMap[q.id] = paletteStatus;

    let evaluationStatus = "unattempted";
    let marksObtained = 0;
    let feedback = existing?.feedback || "";

    if (hasValue) {
      if (q.inputMode === "mcq") {
        const selected = String(rawValue).trim().toLowerCase();
        const isCorrect = selected === String(q.correctOption || "").trim().toLowerCase();
        evaluationStatus = isCorrect ? "correct" : "incorrect";
        marksObtained = isCorrect ? maxMarks : 0;
        feedback = isCorrect
          ? "Auto-graded: Correct option selected."
          : `Auto-graded: Selected (${selected}), correct answer is (${q.correctOption}).`;
      } else {
        // Keep manual evaluation if answer didn't change, otherwise mark pending
        const unchanged = existing && existing.answer === rawValue &&
          ["correct", "partially_correct", "incorrect"].includes(existing.evaluationStatus);
        if (unchanged) {
          evaluationStatus = existing.evaluationStatus;
          marksObtained = existing.marksObtained;
        } else {
          evaluationStatus = "pending";
          marksObtained = 0;
        }
      }
    }

    const record = {
      ...(existing || {}),
      questionId: q.id,
      topicId: q.topicId,
      topicName: q.topicName,
      questionNumber: q.questionNumber,
      questionType: q.questionType,
      inputMode: q.inputMode,
      answer: rawValue ?? "",
      status: paletteStatus,
      maxMarks,
      marksObtained,
      evaluationStatus,
      feedback,
      markedForRevision: Boolean(existing?.markedForRevision),
      lastAttemptId: this.session.testId,
      timestamp: new Date().toISOString()
    };

    this.answersMap.set(q.id, record);
    await db.saveAnswer(record);
    await db.saveActiveExam(this.session);

    if (this.callbacks?.onSaveState) {
      this.callbacks.onSaveState(record);
    }
    return record;
  }

  async goToQuestion(index) {
    if (!this.session) return null;
    if (index < 0 || index >= this.questions.length) return null;

    // Ensure current question isn't left as not_visited
    const prevQ = this.questions[this.session.currentIndex];
    if (prevQ && this.session.statusMap[prevQ.id] === "not_visited") {
      const ans = this.answersMap.get(prevQ.id);
      this.session.statusMap[prevQ.id] = isQuestionAttempted(ans) ? "answered" : "not_answered";
    }

    this.session.currentIndex = index;
    const nextQ = this.questions[index];
    if (this.session.statusMap[nextQ.id] === "not_visited") {
      const ans = this.answersMap.get(nextQ.id);
      this.session.statusMap[nextQ.id] = isQuestionAttempted(ans) ? "answered" : "not_answered";
    }

    await db.saveActiveExam(this.session);
    return nextQ;
  }

  async saveAndNext(currentVal) {
    const q = this.getCurrentQuestion();
    if (!q || !this.session) return;
    const hasVal = currentVal !== null && currentVal !== undefined && String(currentVal).trim().length > 0;
    await this.saveCurrentAnswer(currentVal, hasVal ? "answered" : "not_answered");
    if (this.session.currentIndex < this.questions.length - 1) {
      await this.goToQuestion(this.session.currentIndex + 1);
    }
  }

  async markForReviewAndNext(currentVal) {
    const q = this.getCurrentQuestion();
    if (!q || !this.session) return;
    await this.saveCurrentAnswer(currentVal, "marked_review");
    if (this.session.currentIndex < this.questions.length - 1) {
      await this.goToQuestion(this.session.currentIndex + 1);
    }
  }

  async clearResponse() {
    const q = this.getCurrentQuestion();
    if (!q || !this.session) return;
    await this.saveCurrentAnswer("", "not_answered");
  }

  getPaletteSummary() {
    if (!this.session) {
      return { answered: 0, notAnswered: 0, markedReview: 0, notVisited: 0, total: 0 };
    }
    let answered = 0;
    let notAnswered = 0;
    let markedReview = 0;
    let notVisited = 0;

    for (const q of this.questions) {
      const st = this.session.statusMap[q.id] || "not_visited";
      if (st === "answered") answered++;
      else if (st === "marked_review") markedReview++;
      else if (st === "not_answered") notAnswered++;
      else notVisited++;
    }

    return {
      answered,
      notAnswered,
      markedReview,
      notVisited,
      total: this.questions.length
    };
  }

  async submitExam(autoSubmitted = false) {
    if (!this.session || this.isSubmitting) return null;
    this.isSubmitting = true;
    this.stopTimer();

    const endTime = new Date().toISOString();
    const timeTakenSeconds = Math.max(
      1,
      this.session.totalDurationSeconds - this.session.remainingSeconds
    );

    let attemptedCount = 0;
    let unattemptedCount = 0;
    let correctCount = 0;
    let partiallyCorrectCount = 0;
    let incorrectCount = 0;
    let pendingCount = 0;
    let totalMaxMarks = 0;
    let evaluatedMaxMarks = 0;
    let pendingMaxMarks = 0;
    let marksObtained = 0;

    const questionSnapshots = [];

    for (const q of this.questions) {
      const rawAns = this.answersMap.get(q.id);
      const evaluated = evaluateAnswerOnSubmit(q, rawAns, this.settings);
      evaluated.lastAttemptId = this.session.testId;
      this.answersMap.set(q.id, evaluated);
      await db.saveAnswer(evaluated);

      const maxMarks = evaluated.maxMarks;
      totalMaxMarks += maxMarks;

      if (isQuestionAttempted(evaluated)) {
        attemptedCount++;
        if (evaluated.evaluationStatus === "correct") {
          correctCount++;
          evaluatedMaxMarks += maxMarks;
          marksObtained += evaluated.marksObtained;
        } else if (evaluated.evaluationStatus === "partially_correct") {
          partiallyCorrectCount++;
          evaluatedMaxMarks += maxMarks;
          marksObtained += evaluated.marksObtained;
        } else if (evaluated.evaluationStatus === "incorrect") {
          incorrectCount++;
          evaluatedMaxMarks += maxMarks;
        } else {
          pendingCount++;
          pendingMaxMarks += maxMarks;
        }
      } else {
        unattemptedCount++;
        if (q.inputMode === "mcq") {
          evaluatedMaxMarks += maxMarks;
        }
      }

      questionSnapshots.push({
        questionId: q.id,
        questionNumber: q.questionNumber,
        questionType: q.questionType,
        inputMode: q.inputMode,
        answer: evaluated.answer,
        maxMarks,
        marksObtained: evaluated.marksObtained,
        evaluationStatus: evaluated.evaluationStatus
      });
    }

    const totalQuestions = this.questions.length;
    const attemptPercentage = totalQuestions > 0
      ? round2((attemptedCount / totalQuestions) * 100)
      : 0;
    const scorePercentage = totalMaxMarks > 0
      ? round2((marksObtained / totalMaxMarks) * 100)
      : 0;
    const evaluatedScorePercentage = evaluatedMaxMarks > 0
      ? round2((marksObtained / evaluatedMaxMarks) * 100)
      : null;

    const attemptRecord = {
      testId: this.session.testId,
      topicId: this.session.topicId,
      topicName: this.session.topicName,
      sectionFilter: this.session.sectionFilter,
      mode: this.session.mode,
      startTime: this.session.startTime,
      endTime,
      durationSeconds: this.session.totalDurationSeconds,
      timeTakenSeconds,
      totalQuestions,
      attemptedCount,
      unattemptedCount,
      correctCount,
      partiallyCorrectCount,
      incorrectCount,
      pendingCount,
      totalMaxMarks,
      evaluatedMaxMarks,
      pendingMaxMarks,
      marksObtained,
      attemptPercentage,
      scorePercentage,
      evaluatedScorePercentage,
      status: autoSubmitted ? "auto_submitted" : "completed",
      questionSnapshots
    };

    await db.saveAttempt(attemptRecord);
    await db.clearActiveExam();
    this.session = null;
    this.isSubmitting = false;
    return attemptRecord;
  }

  async exitWithoutSubmitting() {
    this.stopTimer();
    await db.saveActiveExam(this.session);
    this.session = null;
  }
}
