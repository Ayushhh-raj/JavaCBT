/**
 * SheetJS (.xlsx) Multi-Sheet Excel Export Module
 * Requires global `XLSX` loaded from ./lib/xlsx.full.min.js
 */

import { getEffectiveMaxMarks, isQuestionAttempted } from "./evaluation.js";

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

function formatDateOnly(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().slice(0, 10);
}

function formatOptions(options) {
  if (!Array.isArray(options) || !options.length) return "N/A";
  return options.map((o) => `(${o.key}) ${o.text}`).join(" | ");
}

function formatEvalStatus(status) {
  switch (status) {
    case "correct": return "Correct";
    case "partially_correct": return "Partially Correct";
    case "incorrect": return "Incorrect";
    case "pending": return "Pending Evaluation";
    default: return "Unattempted";
  }
}

export function exportWorkbookToExcel({ metrics, questions, answersMap, attempts, settings }) {
  if (typeof window.XLSX === "undefined") {
    throw new Error("SheetJS (XLSX) library is not loaded. Verify lib/xlsx.full.min.js is available.");
  }

  const XLSX = window.XLSX;
  const wb = XLSX.utils.book_new();
  const g = metrics.global;

  // --- Sheet 1: Dashboard ---
  const dashboardRows = [
    ["Java Core CBT Practice & Assessment System - Performance Report"],
    ["Generated On", new Date().toLocaleString()],
    [],
    ["Metric", "Value", "Notes"],
    ["Overall Performance (Evaluated Accuracy %)", `${g.overallAccuracyPercentage}%`, `${g.totalMarksObtained} / ${g.evaluatedMaxMarks} evaluated marks`],
    ["Overall Score % (of Total Bank Marks)", `${g.overallScorePercentage}%`, `${g.totalMarksObtained} / ${g.totalMaxMarks} total marks`],
    ["Overall Attempt Completion %", `${g.overallAttemptPercentage}%`, `${g.totalQuestionsAttempted} / ${g.totalQuestions} questions attempted`],
    ["Total Topics", g.totalTopics, `${g.completedTopics} completed, ${g.incompleteTopics} incomplete`],
    ["Total Questions", g.totalQuestions, "148 MCQs + 208 Coding + 188 Theory"],
    ["Attempted Questions", g.totalQuestionsAttempted, `${g.unattemptedQuestions} remaining`],
    ["Total Tests Attempted", g.totalTestsAttempted, "Recorded test sessions"],
    ["Correct Answers", g.correctAnswers, g.partiallyCorrectAnswers ? `${g.partiallyCorrectAnswers} partially correct` : "Full marks"],
    ["Incorrect Answers", g.incorrectAnswers, "Evaluated as incorrect"],
    ["Pending Evaluations", g.pendingQuestions, `${g.pendingMaxMarks} marks awaiting manual review`],
    ["Overall Percentage", `${g.overallAccuracyPercentage}%`, "Based on evaluated answers only"],
    ["Average Test Score", `${g.averageTestScore}%`, "Mean score across evaluated test attempts"],
    ["Completed Topics", g.completedTopics, "All questions in topic attempted"],
    ["Incomplete Topics", g.incompleteTopics, "Not started or partially attempted"]
  ];

  const wsDashboard = XLSX.utils.aoa_to_sheet(dashboardRows);
  wsDashboard["!cols"] = [{ wch: 42 }, { wch: 24 }, { wch: 44 }];
  XLSX.utils.book_append_sheet(wb, wsDashboard, "Dashboard");

  // --- Sheet 2: Topic Wise Performance ---
  const topicData = metrics.topicStats.map((t) => ({
    "Topic Name": `Topic ${t.topicNumber}: ${t.topicName}`,
    "Total Questions": t.totalQuestions,
    "Attempted": t.attemptedCount,
    "Remaining": t.remainingCount,
    "Attempt %": `${t.attemptPercentage}%`,
    "Total Marks": t.totalMaxMarks,
    "Evaluated Marks Pool": t.evaluatedMaxMarks,
    "Marks Obtained": t.marksObtained,
    "Percentage": t.evaluatedScorePercentage !== null ? `${t.evaluatedScorePercentage}%` : "N/A (Pending)",
    "Total Topic Score %": `${t.scorePercentage}%`,
    "Pending Evaluations": t.pendingCount,
    "Completion Status": t.completionStatus
  }));

  const wsTopics = XLSX.utils.json_to_sheet(topicData);
  wsTopics["!cols"] = [
    { wch: 42 }, { wch: 15 }, { wch: 12 }, { wch: 12 }, { wch: 12 },
    { wch: 13 }, { wch: 18 }, { wch: 15 }, { wch: 16 }, { wch: 18 },
    { wch: 18 }, { wch: 16 }
  ];
  XLSX.utils.book_append_sheet(wb, wsTopics, "Topic Wise Performance");

  // --- Sheet 3: Complete Answer Records ---
  const allRecords = questions.map((q) => {
    const ans = answersMap.get(q.id);
    const maxMarks = getEffectiveMaxMarks(q, ans, settings);
    const attempted = isQuestionAttempted(ans);
    const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");
    const fullPrompt = q.codeSnippet ? `${q.prompt}\n${q.codeSnippet}` : q.prompt;

    return {
      "Topic Name": `Topic ${q.topicNumber}: ${q.topicName}`,
      "Question Number": q.questionNumber,
      "Question": fullPrompt,
      "Question Type": q.questionType,
      "Options": formatOptions(q.options),
      "Correct Answer": q.correctAnswer,
      "My Answer": attempted ? String(ans.answer) : "",
      "Maximum Marks": maxMarks,
      "Marks Obtained": attempted ? Number(ans?.marksObtained || 0) : 0,
      "Evaluation Status": formatEvalStatus(evalStatus),
      "Attempt Date": ans?.timestamp ? formatDate(ans.timestamp) : ""
    };
  });

  const wsRecords = XLSX.utils.json_to_sheet(allRecords);
  wsRecords["!cols"] = [
    { wch: 32 }, { wch: 16 }, { wch: 48 }, { wch: 18 }, { wch: 36 },
    { wch: 48 }, { wch: 40 }, { wch: 15 }, { wch: 15 }, { wch: 18 }, { wch: 22 }
  ];
  XLSX.utils.book_append_sheet(wb, wsRecords, "Complete Answer Records");

  // --- Sheet 4: Incorrect and Pending ---
  const incorrectAndPending = [];
  for (const q of questions) {
    const ans = answersMap.get(q.id);
    const attempted = isQuestionAttempted(ans);
    const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");

    if (
      evalStatus === "incorrect" ||
      evalStatus === "partially_correct" ||
      evalStatus === "pending" ||
      ans?.markedForRevision
    ) {
      const fullPrompt = q.codeSnippet ? `${q.prompt}\n${q.codeSnippet}` : q.prompt;
      let reason = ans?.feedback || "";
      if (!reason) {
        if (evalStatus === "incorrect" && q.explanation) reason = q.explanation;
        else if (evalStatus === "pending") reason = "Awaiting manual evaluation against reference answer.";
        else if (ans?.markedForRevision) reason = "Marked for revision.";
      }

      incorrectAndPending.push({
        "Topic": `Topic ${q.topicNumber}: ${q.topicName}`,
        "Question": `[${q.questionNumber}] ${fullPrompt}`,
        "My Answer": attempted ? String(ans.answer) : "(Not Attempted)",
        "Correct Answer": q.correctAnswer,
        "Reason / Feedback": reason,
        "Status": ans?.markedForRevision && evalStatus === "correct"
          ? "Marked for Revision"
          : formatEvalStatus(evalStatus)
      });
    }
  }

  const wsIncPend = incorrectAndPending.length > 0
    ? XLSX.utils.json_to_sheet(incorrectAndPending)
    : XLSX.utils.aoa_to_sheet([
        ["Topic", "Question", "My Answer", "Correct Answer", "Reason / Feedback", "Status"],
        ["No incorrect or pending questions found.", "", "", "", "", ""]
      ]);
  wsIncPend["!cols"] = [
    { wch: 32 }, { wch: 48 }, { wch: 38 }, { wch: 48 }, { wch: 38 }, { wch: 20 }
  ];
  XLSX.utils.book_append_sheet(wb, wsIncPend, "Incorrect and Pending");

  // --- Sheet 5: Attempt History ---
  const historyRows = attempts.map((att) => {
    const pct = att.evaluatedScorePercentage !== null && att.evaluatedScorePercentage !== undefined
      ? `${att.evaluatedScorePercentage}%`
      : `${att.scorePercentage}%`;
    return {
      "Test ID": att.testId,
      "Topic": att.topicName,
      "Attempt Date": formatDateOnly(att.startTime),
      "Start Time": formatDate(att.startTime),
      "End Time": formatDate(att.endTime),
      "Score": `${att.marksObtained} / ${att.evaluatedMaxMarks || att.totalMaxMarks}`,
      "Percentage": pct
    };
  });

  const wsHistory = historyRows.length > 0
    ? XLSX.utils.json_to_sheet(historyRows)
    : XLSX.utils.aoa_to_sheet([
        ["Test ID", "Topic", "Attempt Date", "Start Time", "End Time", "Score", "Percentage"],
        ["No test attempts recorded yet.", "", "", "", "", "", ""]
      ]);
  wsHistory["!cols"] = [
    { wch: 20 }, { wch: 36 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 16 }, { wch: 14 }
  ];
  XLSX.utils.book_append_sheet(wb, wsHistory, "Attempt History");

  const filename = `Java_Core_CBT_Report_${new Date().toISOString().slice(0, 10)}.xlsx`;
  XLSX.writeFile(wb, filename);
  return filename;
}
