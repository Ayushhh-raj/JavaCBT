/**
 * Main Application Controller for Java Core CBT Practice & Assessment System
 */

import { db } from "./database.js";
import { ExamEngine } from "./exam.js";
import {
  analyzeAnswerKeywords,
  buildManualEvaluationRecord,
  computeMetrics,
  getEffectiveMaxMarks,
  isQuestionAttempted
} from "./evaluation.js";
import {
  renderQuestionTypeChart,
  renderStatusDoughnut,
  renderTopicPerformanceBarChart
} from "./analytics.js";
import { exportWorkbookToExcel } from "./excel.js";
import { extractTextFromPdfBuffer, parseStudyText } from "./pdf-parser.js";

const state = {
  topics: [],
  questions: [],
  answersMap: new Map(),
  attempts: [],
  settings: null,
  metrics: null,
  activeView: "dashboard",
  selectedResultTestId: null,
  revisionTab: "incorrect",
  pendingConfigTopicId: null,
  parsedImportData: null,
  deferredInstallPrompt: null
};

const examEngine = new ExamEngine({
  onTick: (remSec, totalSec) => updateExamTimerUI(remSec, totalSec),
  onAutoSubmit: async () => {
    showToast("Exam time expired! Auto-submitting your test...", "warning");
    await finalizeAndShowResults(true);
  },
  onSaveState: () => {
    const pill = document.getElementById("examAutosaveStatus");
    if (pill) {
      pill.textContent = `● Saved ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
    }
  }
});

// --- Utility Helpers ---
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatDateShort(iso) {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
}

function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function openModal(id) {
  document.getElementById(id)?.classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id)?.classList.add("hidden");
}

// --- Initialization ---
async function initApp() {
  state.settings = db.getSettings();
  applyTheme(state.settings.theme);

  try {
    const seeded = await db.ensureSeeded("./data/questions.json");
    state.topics = seeded.topics;
    state.questions = seeded.questions;
    state.answersMap = await db.getAllAnswersMap();
    state.attempts = await db.getAllAttempts();

    recomputeMetrics();
    populateFilterDropdowns();
    bindEvents();
    setupPWA();
    updateNetworkIndicator();

    // Restore an active exam if the user refreshed mid-exam
    const savedSession = await db.getActiveExam();
    if (savedSession) {
      const restored = await examEngine.restoreSession(
        savedSession,
        state.questions,
        state.answersMap,
        state.settings
      );
      if (restored) {
        updateActiveExamIndicators(true);
        showToast("Restored your in-progress CBT exam session and saved answers.", "success");
      } else {
        // Auto-submitted on restore because timer ran out
        await refreshDataFromDB();
        updateActiveExamIndicators(false);
        showToast("Previous exam timer elapsed while away; test was auto-submitted.", "warning");
      }
    }

    renderAllViews();
    if (examEngine.session) {
      switchView("exam");
      renderExamQuestion();
    }
  } catch (err) {
    console.error(err);
    showToast(`Initialization error: ${err.message}`, "error");
  }
}

async function refreshDataFromDB() {
  state.topics = (await db.getAll("topics")).sort((a, b) => a.topicNumber - b.topicNumber);
  state.questions = (await db.getAll("questions")).sort((a, b) => a.orderIndex - b.orderIndex);
  state.answersMap = await db.getAllAnswersMap();
  state.attempts = await db.getAllAttempts();
  recomputeMetrics();
  populateFilterDropdowns();
}

function recomputeMetrics() {
  state.metrics = computeMetrics(
    state.topics,
    state.questions,
    state.answersMap,
    state.attempts,
    state.settings
  );
  const pendingCount = state.metrics.global.pendingQuestions;
  const badge = document.getElementById("pendingEvalBadge");
  if (badge) {
    badge.textContent = String(pendingCount);
    badge.classList.toggle("hidden", pendingCount === 0);
  }
}

function populateFilterDropdowns() {
  const topicOptions = [`<option value="ALL">All 27 Topics</option>`]
    .concat(state.topics.map((t) => `<option value="${escapeHtml(t.id)}">T${t.topicNumber}. ${escapeHtml(t.name)}</option>`))
    .join("");

  const bankSelect = document.getElementById("bankTopicFilter");
  const evalSelect = document.getElementById("evalTopicFilter");
  if (bankSelect) bankSelect.innerHTML = topicOptions;
  if (evalSelect) evalSelect.innerHTML = topicOptions;
}

// --- Navigation & Theme ---
const VIEW_META = {
  dashboard: ["Dashboard", "Core Java Interview Notebook · Performance Overview"],
  topics: ["Topic-Wise Exams", "All 27 PDF Topics · Start or Continue Any Test"],
  bank: ["Question Bank", "Browse, Search, Configure Marks & Review All 544 Questions"],
  exam: ["CBT Exam Interface", "Auto-Saving Computer-Based Test Environment"],
  results: ["Results & Evaluation", "Score Summary, Side-by-Side Subjective Grading & Attempt History"],
  analytics: ["Analytics & Revision", "Topic Performance Charts, Strong/Weak Topics & Revision Queue"],
  settings: ["Backup, PDF & Settings", "Marking Rules, 5-Sheet Excel Export, JSON Backup & PDF Importer"]
};

function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById(`view-${viewName}`)?.classList.add("active");

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });

  const [title, sub] = VIEW_META[viewName] || ["Java Core CBT", ""];
  document.getElementById("pageTitle").textContent = title;
  document.getElementById("pageSubtitle").textContent = sub;

  // Close mobile drawer
  document.getElementById("sidebar")?.classList.remove("open");
  document.getElementById("sidebarBackdrop")?.classList.add("hidden");

  if (viewName === "dashboard") renderDashboard();
  else if (viewName === "topics") renderTopicsGrid();
  else if (viewName === "bank") renderQuestionBank();
  else if (viewName === "exam") renderExamShell();
  else if (viewName === "results") renderResultsAndEvaluation();
  else if (viewName === "analytics") renderAnalyticsView();
  else if (viewName === "settings") renderSettingsView();
}

function applyTheme(theme) {
  const mode = theme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", mode);
  const btn = document.getElementById("themeToggleBtn");
  if (btn) btn.textContent = mode === "dark" ? "☀️" : "🌙";
}

function updateActiveExamIndicators(isLive) {
  document.getElementById("activeExamPill")?.classList.toggle("hidden", !isLive);
  document.getElementById("resumeExamBannerBtn")?.classList.toggle("hidden", !isLive);
}

// --- Render All ---
function renderAllViews() {
  renderDashboard();
  renderTopicsGrid();
  renderQuestionBank();
  renderExamShell();
  renderResultsAndEvaluation();
  renderAnalyticsView();
  renderSettingsView();
}

// --- 1. Dashboard ---
function renderDashboard() {
  const g = state.metrics.global;

  document.getElementById("dashAttemptPct").textContent = `${g.overallAttemptPercentage}%`;
  document.getElementById("dashAttemptFraction").textContent = `${g.totalQuestionsAttempted} / ${g.totalQuestions} questions`;
  document.getElementById("dashAttemptBar").style.width = `${Math.min(100, g.overallAttemptPercentage)}%`;

  document.getElementById("dashAccuracyPct").textContent = `${g.overallAccuracyPercentage}%`;
  document.getElementById("dashScoreFraction").textContent = `${g.totalMarksObtained} / ${g.evaluatedMaxMarks} evaluated marks`;
  document.getElementById("dashAccuracyBar").style.width = `${Math.min(100, g.overallAccuracyPercentage)}%`;

  document.getElementById("dashPendingBannerNote").textContent =
    g.pendingQuestions > 0
      ? `${g.pendingQuestions} subjective/coding answers (${g.pendingMaxMarks} marks) are pending manual evaluation and excluded from Evaluated Accuracy %.`
      : "All attempted answers are currently evaluated. Pending subjective/coding answers are always tracked separately.";

  const kpis = [
    { label: "Total Topics", value: g.totalTopics, sub: "From PDF index", accent: "accent-blue" },
    { label: "Total Questions", value: g.totalQuestions, sub: "148 MCQ · 208 Code · 188 Theory", accent: "" },
    { label: "Total Tests Attempted", value: g.totalTestsAttempted, sub: "Completed sessions", accent: "" },
    { label: "Questions Attempted", value: g.totalQuestionsAttempted, sub: `${g.overallAttemptPercentage}% completion`, accent: "accent-blue" },
    { label: "Correct Answers", value: g.correctAnswers, sub: g.partiallyCorrectAnswers ? `+${g.partiallyCorrectAnswers} partial` : "Full credit", accent: "accent-green" },
    { label: "Incorrect Answers", value: g.incorrectAnswers, sub: "Needs revision", accent: "accent-red" },
    { label: "Pending Questions", value: g.unattemptedQuestions + g.pendingQuestions, sub: `${g.unattemptedQuestions} unattempted · ${g.pendingQuestions} eval pending`, accent: "accent-yellow" },
    { label: "Overall Accuracy %", value: `${g.overallAccuracyPercentage}%`, sub: `${g.totalMarksObtained} / ${g.evaluatedMaxMarks} marks`, accent: "accent-green" },
    { label: "Average Test Score", value: `${g.averageTestScore}%`, sub: "Across evaluated tests", accent: "" },
    { label: "Completed Topics", value: g.completedTopics, sub: "100% attempted", accent: "accent-green" },
    { label: "Incomplete Topics", value: g.incompleteTopics, sub: "Remaining to finish", accent: "" }
  ];

  const kpiGrid = document.getElementById("dashboardKpiGrid");
  kpiGrid.innerHTML = kpis
    .map(
      (k) => `
      <div class="kpi-card ${k.accent}">
        <span class="kpi-label">${escapeHtml(k.label)}</span>
        <strong class="kpi-value">${escapeHtml(k.value)}</strong>
        <span class="kpi-sub">${escapeHtml(k.sub)}</span>
      </div>`
    )
    .join("");

  // Charts
  renderStatusDoughnut(document.getElementById("dashDoughnutCanvas"), g);
  renderQuestionTypeChart(document.getElementById("dashTypeCanvas"), state.questions, state.answersMap);

  // Recent Attempts
  const recentWrap = document.getElementById("dashRecentAttempts");
  if (state.attempts.length === 0) {
    recentWrap.innerHTML = `<p class="muted">No test attempts yet. Open Topic-Wise Exams to start your first test.</p>`;
  } else {
    recentWrap.innerHTML = state.attempts
      .slice(0, 5)
      .map((a) => {
        const scoreLabel = a.evaluatedScorePercentage !== null
          ? `${a.evaluatedScorePercentage}% (${a.marksObtained}/${a.evaluatedMaxMarks})`
          : "Pending Eval";
        return `
          <div class="list-row">
            <div>
              <strong>${escapeHtml(a.topicName)}</strong>
              <div class="muted-sm">${formatDateShort(a.startTime)} · ${a.attemptedCount}/${a.totalQuestions} attempted</div>
            </div>
            <div class="btn-row">
              <span class="badge badge-blue">${escapeHtml(scoreLabel)}</span>
              <button class="btn btn-xs btn-outline" data-view-attempt="${escapeHtml(a.testId)}">Open</button>
            </div>
          </div>`;
      })
      .join("");
  }

  // Recommendations
  const recWrap = document.getElementById("dashRecommendations");
  const recs = [];
  if (g.pendingQuestions > 0) {
    recs.push({
      title: `Grade ${g.pendingQuestions} Pending Subjective/Coding Answers`,
      sub: `${g.pendingMaxMarks} marks waiting for self-evaluation`,
      btn: `<button class="btn btn-xs btn-warning" data-goto="results">Evaluate Now</button>`
    });
  }
  if (state.metrics.weakTopics.length > 0) {
    const wt = state.metrics.weakTopics[0];
    recs.push({
      title: `Revise Weak Topic: T${wt.topicNumber}. ${wt.topicName}`,
      sub: `Evaluated score: ${wt.evaluatedScorePercentage}%`,
      btn: `<button class="btn btn-xs btn-primary" data-launch-topic="${escapeHtml(wt.topicId)}">Practice</button>`
    });
  }
  const nextUnstarted = state.metrics.topicStats.find((t) => t.completionStatus !== "Completed");
  if (nextUnstarted) {
    recs.push({
      title: `Continue Topic ${nextUnstarted.topicNumber}: ${nextUnstarted.topicName}`,
      sub: `${nextUnstarted.attemptedCount}/${nextUnstarted.totalQuestions} questions attempted`,
      btn: `<button class="btn btn-xs btn-success" data-launch-topic="${escapeHtml(nextUnstarted.topicId)}">${nextUnstarted.attemptedCount > 0 ? "Continue Test" : "Start Test"}</button>`
    });
  }
  recWrap.innerHTML = recs.length
    ? recs
        .map(
          (r) => `
          <div class="list-row">
            <div>
              <strong>${escapeHtml(r.title)}</strong>
              <div class="muted-sm">${escapeHtml(r.sub)}</div>
            </div>
            ${r.btn}
          </div>`
        )
        .join("")
    : `<p class="muted">Great job! All topics are completed and evaluated.</p>`;
}

// --- 2. Topic-Wise Exams ---
function renderTopicsGrid() {
  const search = (document.getElementById("topicSearchInput")?.value || "").toLowerCase().trim();
  const statusFilter = document.getElementById("topicStatusFilter")?.value || "ALL";
  const typeFilter = document.getElementById("topicTypeFilter")?.value || "ALL";

  const filtered = state.metrics.topicStats.filter((t) => {
    const topicObj = state.topics.find((x) => x.id === t.topicId);
    if (search && !t.topicName.toLowerCase().includes(search) && !`topic ${t.topicNumber}`.includes(search)) {
      return false;
    }
    if (statusFilter !== "ALL" && t.completionStatus !== statusFilter) return false;
    if (typeFilter === "HAS_MCQ" && (topicObj?.counts?.mcq || 0) === 0) return false;
    if (typeFilter === "PROGRAM_SET" && (topicObj?.counts?.mcq || 0) > 0) return false;
    return true;
  });

  const grid = document.getElementById("topicsGrid");
  if (!filtered.length) {
    grid.innerHTML = `<div class="card"><p class="muted">No topics match your current filter.</p></div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((t) => {
      const topicObj = state.topics.find((x) => x.id === t.topicId);
      const counts = topicObj?.counts || { mcq: 0, coding: 0, theory: 0 };
      const statusBadgeClass =
        t.completionStatus === "Completed"
          ? "badge-green"
          : t.completionStatus === "In Progress"
          ? "badge-yellow"
          : "badge-muted";

      const evalScoreText = t.evaluatedScorePercentage !== null ? `${t.evaluatedScorePercentage}%` : "N/A";
      const bestText = t.bestScore !== null ? `${t.bestScore}%` : "—";
      const latestText = t.latestScore !== null ? `${t.latestScore}%` : "—";
      const actionLabel = t.attemptedCount > 0 && t.remainingCount > 0 ? "Continue Test" : "Start Test";

      return `
        <article class="topic-card">
          <div class="topic-card-top">
            <div>
              <span class="badge badge-blue">Topic ${t.topicNumber} · pp. ${escapeHtml(t.pageRange || "—")}</span>
              <h4 class="topic-title">${escapeHtml(t.topicName)}</h4>
              <span class="muted-sm">${counts.mcq} MCQ · ${counts.coding} Coding · ${counts.theory} Theory</span>
            </div>
            <span class="badge ${statusBadgeClass}">${escapeHtml(t.completionStatus)}</span>
          </div>

          <div class="topic-stats-grid">
            <div class="topic-stat-item"><span>Total Qs</span><strong>${t.totalQuestions}</strong></div>
            <div class="topic-stat-item"><span>Attempted</span><strong>${t.attemptedCount}</strong></div>
            <div class="topic-stat-item"><span>Remaining</span><strong>${t.remainingCount}</strong></div>
            <div class="topic-stat-item"><span>Last Attempt</span><strong>${formatDateShort(t.lastAttemptDate)}</strong></div>
            <div class="topic-stat-item"><span>Best Score</span><strong>${bestText}</strong></div>
            <div class="topic-stat-item"><span>Latest Score</span><strong>${latestText}</strong></div>
          </div>

          <div class="topic-bars">
            <div class="bar-label-row">
              <span class="muted-sm">Attempt Completion</span>
              <strong>${t.attemptPercentage}%</strong>
            </div>
            <div class="progress-track">
              <div class="progress-fill blue" style="width: ${Math.min(100, t.attemptPercentage)}%"></div>
            </div>
            <div class="bar-label-row">
              <span class="muted-sm">Evaluated Score ${t.pendingCount ? `(${t.pendingCount} pending)` : ""}</span>
              <strong>${evalScoreText}</strong>
            </div>
            <div class="progress-track">
              <div class="progress-fill green" style="width: ${Math.min(100, t.evaluatedScorePercentage || 0)}%"></div>
            </div>
          </div>

          <div class="btn-row">
            <button class="btn btn-primary btn-sm full-width" data-launch-topic="${escapeHtml(t.topicId)}">
              ${actionLabel}
            </button>
          </div>
        </article>`;
    })
    .join("");
}

// --- 3. Question Bank Explorer ---
function renderQuestionBank() {
  const search = (document.getElementById("bankSearchInput")?.value || "").toLowerCase().trim();
  const topicId = document.getElementById("bankTopicFilter")?.value || "ALL";
  const typeFilter = document.getElementById("bankTypeFilter")?.value || "ALL";
  const evalFilter = document.getElementById("bankEvalFilter")?.value || "ALL";

  const filtered = state.questions.filter((q) => {
    if (topicId !== "ALL" && q.topicId !== topicId) return false;
    if (typeFilter !== "ALL") {
      if (["mcq", "code", "subjective"].includes(typeFilter)) {
        if (q.inputMode !== typeFilter) return false;
      } else if (q.questionType !== typeFilter) {
        return false;
      }
    }

    const ans = state.answersMap.get(q.id);
    const attempted = isQuestionAttempted(ans);
    const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");

    if (evalFilter !== "ALL") {
      if (evalFilter === "revision") {
        if (!ans?.markedForRevision) return false;
      } else if (evalFilter === "manual_review") {
        if (!q.needsManualReview) return false;
      } else if (evalStatus !== evalFilter) {
        return false;
      }
    }

    if (search) {
      const hay = `${q.topicName} ${q.questionNumber} ${q.prompt} ${q.codeSnippet || ""} ${q.correctAnswer}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }

    return true;
  });

  document.getElementById("bankCountLabel").textContent = `Showing ${filtered.length} of ${state.questions.length} questions`;

  const list = document.getElementById("bankList");
  const visible = filtered.slice(0, 80); // Keep DOM crisp; prompt filter narrows further
  if (!visible.length) {
    list.innerHTML = `<div class="card"><p class="muted">No questions match your search/filter.</p></div>`;
    return;
  }

  const extraNotice = filtered.length > 80
    ? `<div class="alert alert-info">Showing first 80 of ${filtered.length} matching questions. Use Topic or Search filters to narrow down.</div>`
    : "";

  list.innerHTML =
    extraNotice +
    visible
      .map((q) => {
        const ans = state.answersMap.get(q.id);
        const maxMarks = getEffectiveMaxMarks(q, ans, state.settings);
        const attempted = isQuestionAttempted(ans);
        const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");
        const statusBadge = getStatusBadgeHtml(evalStatus, ans?.markedForRevision);

        return `
          <div class="bank-card">
            <div class="card-header wrap" style="margin-bottom: 4px;">
              <div class="btn-row">
                <span class="badge badge-blue">T${q.topicNumber} · ${escapeHtml(q.questionNumber)}</span>
                <span class="badge badge-purple">${escapeHtml(q.questionType)}</span>
                <span class="badge badge-muted">Max: ${maxMarks}m</span>
                ${q.needsManualReview ? `<span class="badge badge-red">Needs Manual Review</span>` : ""}
                ${statusBadge}
              </div>
              <div class="btn-row">
                <button class="btn btn-xs btn-outline" data-inspect-q="${escapeHtml(q.id)}">View / Edit Marks</button>
                <button class="btn btn-xs btn-primary" data-practice-q="${escapeHtml(q.id)}">Practice</button>
              </div>
            </div>
            <div><strong>${escapeHtml(q.topicName)}</strong></div>
            <p style="margin: 0; white-space: pre-wrap;">${escapeHtml(q.prompt)}</p>
            ${q.codeSnippet ? `<pre class="code-snippet"><code>${escapeHtml(q.codeSnippet)}</code></pre>` : ""}
          </div>`;
      })
      .join("");
}

function getStatusBadgeHtml(evalStatus, markedForRevision = false) {
  let html = "";
  if (evalStatus === "correct") html += `<span class="badge badge-green">Correct</span>`;
  else if (evalStatus === "partially_correct") html += `<span class="badge badge-blue">Partially Correct</span>`;
  else if (evalStatus === "incorrect") html += `<span class="badge badge-red">Incorrect</span>`;
  else if (evalStatus === "pending") html += `<span class="badge badge-yellow">Pending Evaluation</span>`;
  else html += `<span class="badge badge-muted">Unattempted</span>`;

  if (markedForRevision) {
    html += ` <span class="badge badge-yellow">Revision</span>`;
  }
  return html;
}

// --- 4. Exam Launcher & CBT Interface ---
function openExamConfigModal(topicId) {
  const topic = state.topics.find((t) => t.id === topicId);
  if (!topic) return;
  state.pendingConfigTopicId = topicId;

  document.getElementById("examConfigTitle").textContent = `Topic ${topic.topicNumber}: ${topic.name}`;
  document.getElementById("examConfigTopicDesc").textContent =
    `Total ${topic.counts.total} questions (${topic.counts.mcq} MCQs, ${topic.counts.coding} Coding, ${topic.counts.theory} Theory).`;

  const secSelect = document.getElementById("examSectionSelect");
  const opts = [`<option value="ALL">All Sections (${topic.counts.total} Qs)</option>`];
  if (topic.counts.mcq > 0) opts.push(`<option value="A">Section A — MCQs Only (${topic.counts.mcq} Qs)</option>`);
  if (topic.counts.coding > 0) opts.push(`<option value="B">Section B — Java Coding Only (${topic.counts.coding} Qs)</option>`);
  if (topic.counts.theory > 0) opts.push(`<option value="C">Section C — Interview Theory Only (${topic.counts.theory} Qs)</option>`);
  secSelect.innerHTML = opts.join("");

  updateExamConfigDurationEstimate();
  openModal("examConfigModal");
}

function updateExamConfigDurationEstimate() {
  const topicId = state.pendingConfigTopicId;
  const sectionFilter = document.getElementById("examSectionSelect")?.value || "ALL";
  const qs = getTopicFilteredQuestions(topicId, sectionFilter);
  const recSecs = examEngine.getRecommendedDurationSeconds(qs, state.settings);
  document.getElementById("examDurationInput").value = String(Math.max(1, Math.round(recSecs / 60)));
}

function getTopicFilteredQuestions(topicId, sectionFilter) {
  return state.questions.filter((q) => {
    if (q.topicId !== topicId) return false;
    if (sectionFilter !== "ALL" && q.section !== sectionFilter) return false;
    return true;
  });
}

async function startConfiguredExam() {
  const topicId = state.pendingConfigTopicId;
  const topic = state.topics.find((t) => t.id === topicId);
  if (!topic) return;

  const sectionFilter = document.getElementById("examSectionSelect").value;
  const resumeMode = document.getElementById("examResumeMode").value;
  const durationMinutes = Number(document.getElementById("examDurationInput").value) || null;

  const questionsList = getTopicFilteredQuestions(topicId, sectionFilter);
  closeModal("examConfigModal");

  await launchExamWithQuestions({
    topicId: topic.id,
    topicName: `Topic ${topic.topicNumber}: ${topic.name}`,
    sectionFilter,
    mode: "topic",
    questionsList,
    durationMinutes,
    resumeMode
  });
}

async function launchExamWithQuestions({
  topicId,
  topicName,
  sectionFilter = "ALL",
  mode = "topic",
  questionsList,
  durationMinutes = null,
  resumeMode = "continue"
}) {
  try {
    await examEngine.startExam({
      topicId,
      topicName,
      sectionFilter,
      mode,
      questionsList,
      answersMap: state.answersMap,
      settings: state.settings,
      durationMinutes,
      resumeMode
    });
    updateActiveExamIndicators(true);
    switchView("exam");
    renderExamShell();
    renderExamQuestion();
    showToast(`Started CBT exam: ${topicName}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

function renderExamShell() {
  const hasSession = Boolean(examEngine.session);
  document.getElementById("examEmptyState")?.classList.toggle("hidden", hasSession);
  document.getElementById("examWorkspace")?.classList.toggle("hidden", !hasSession);
  if (hasSession) {
    renderExamQuestion();
  }
}

function updateExamTimerUI(remSec, totalSec) {
  const display = document.getElementById("examTimerDisplay");
  const box = document.getElementById("examTimerBox");
  if (!display || !box) return;
  display.textContent = formatDuration(remSec);
  box.classList.remove("warning", "critical");
  if (remSec <= 60) box.classList.add("critical");
  else if (remSec <= Math.min(300, Math.floor(totalSec * 0.2))) box.classList.add("warning");
}

function renderExamQuestion() {
  const session = examEngine.session;
  const q = examEngine.getCurrentQuestion();
  if (!session || !q) return;

  const ansRec = examEngine.getCurrentAnswerRecord();
  const maxMarks = getEffectiveMaxMarks(q, ansRec, state.settings);

  document.getElementById("examTopicBadge").textContent = session.sectionFilter === "ALL" ? "Full Topic" : `Section ${session.sectionFilter}`;
  document.getElementById("examTitleHeading").textContent = session.topicName;
  updateExamTimerUI(session.remainingSeconds, session.totalDurationSeconds);

  const pauseBtn = document.getElementById("examPauseBtn");
  pauseBtn.textContent = session.paused ? "▶ Resume" : "⏸ Pause";

  document.getElementById("examQCounter").textContent = `Question ${session.currentIndex + 1} of ${examEngine.questions.length}`;
  document.getElementById("examQNumber").textContent = q.questionNumber;
  document.getElementById("examQType").textContent = q.questionType;
  document.getElementById("examQMarks").textContent = `Max Marks: ${maxMarks}`;
  document.getElementById("examRevisionCheckbox").checked = Boolean(ansRec?.markedForRevision);

  document.getElementById("examPromptText").textContent = q.prompt;
  const codeBox = document.getElementById("examCodeSnippet");
  if (q.codeSnippet) {
    codeBox.querySelector("code").textContent = q.codeSnippet;
    codeBox.classList.remove("hidden");
  } else {
    codeBox.classList.add("hidden");
  }

  const mcqArea = document.getElementById("examMcqArea");
  const subjArea = document.getElementById("examSubjectiveArea");
  const codeArea = document.getElementById("examCodeArea");

  mcqArea.classList.add("hidden");
  subjArea.classList.add("hidden");
  codeArea.classList.add("hidden");

  const savedVal = ansRec?.answer ?? "";

  if (q.inputMode === "mcq" && Array.isArray(q.options)) {
    mcqArea.classList.remove("hidden");
    mcqArea.innerHTML = q.options
      .map((opt) => {
        const checked = String(savedVal).toLowerCase() === opt.key.toLowerCase();
        return `
          <label class="mcq-option ${checked ? "selected" : ""}">
            <input type="radio" name="mcqOption" value="${escapeHtml(opt.key)}" ${checked ? "checked" : ""} />
            <span class="mcq-key">(${escapeHtml(opt.key)})</span>
            <span>${escapeHtml(opt.text)}</span>
          </label>`;
      })
      .join("");

    mcqArea.querySelectorAll('input[name="mcqOption"]').forEach((radio) => {
      radio.addEventListener("change", async (e) => {
        mcqArea.querySelectorAll(".mcq-option").forEach((el) => el.classList.remove("selected"));
        e.target.closest(".mcq-option")?.classList.add("selected");
        await examEngine.saveCurrentAnswer(e.target.value);
        renderExamPalette();
      });
    });
  } else if (q.inputMode === "code") {
    codeArea.classList.remove("hidden");
    const codeInput = document.getElementById("examCodeInput");
    codeInput.value = savedVal;
    updateCodeGutter();
  } else {
    subjArea.classList.remove("hidden");
    document.getElementById("examSubjectiveInput").value = savedVal;
  }

  // Prev/Next button states
  document.getElementById("examPrevBtn").disabled = session.currentIndex === 0;
  document.getElementById("examNextBtn").disabled = session.currentIndex === examEngine.questions.length - 1;

  renderExamPalette();
}

function getCurrentEditorValue() {
  const q = examEngine.getCurrentQuestion();
  if (!q) return "";
  if (q.inputMode === "mcq") {
    const checked = document.querySelector('#examMcqArea input[name="mcqOption"]:checked');
    return checked ? checked.value : "";
  }
  if (q.inputMode === "code") {
    return document.getElementById("examCodeInput").value;
  }
  return document.getElementById("examSubjectiveInput").value;
}

function updateCodeGutter() {
  const ta = document.getElementById("examCodeInput");
  const gutter = document.getElementById("examCodeGutter");
  if (!ta || !gutter) return;
  const linesCount = Math.max(1, ta.value.split("\n").length);
  const nums = [];
  for (let i = 1; i <= linesCount; i++) nums.push(i);
  gutter.textContent = nums.join("\n");
}

function renderExamPalette() {
  const session = examEngine.session;
  if (!session) return;

  const summary = examEngine.getPaletteSummary();
  document.getElementById("legendAnswered").textContent = String(summary.answered);
  document.getElementById("legendNotAnswered").textContent = String(summary.notAnswered);
  document.getElementById("legendMarked").textContent = String(summary.markedReview);
  document.getElementById("legendNotVisited").textContent = String(summary.notVisited);

  const grid = document.getElementById("examPaletteGrid");
  grid.innerHTML = examEngine.questions
    .map((q, idx) => {
      const st = session.statusMap[q.id] || "not_visited";
      const isCur = idx === session.currentIndex;
      return `
        <button type="button" class="palette-btn ${st} ${isCur ? "current" : ""}" data-palette-idx="${idx}" title="${escapeHtml(q.questionNumber)} (${st.replace("_", " ")})">
          ${idx + 1}
        </button>`;
    })
    .join("");
}

function openSubmitConfirmationModal() {
  if (!examEngine.session) return;
  const s = examEngine.getPaletteSummary();
  document.getElementById("submitSummaryStats").innerHTML = `
    <div class="summary-cell"><span>Total Questions</span><strong>${s.total}</strong></div>
    <div class="summary-cell"><span>Answered (Green)</span><strong style="color:var(--success)">${s.answered}</strong></div>
    <div class="summary-cell"><span>Not Answered (Red)</span><strong style="color:var(--danger)">${s.notAnswered}</strong></div>
    <div class="summary-cell"><span>Marked for Review (Yellow)</span><strong style="color:var(--warning-text)">${s.markedReview}</strong></div>
    <div class="summary-cell"><span>Not Visited (Grey)</span><strong>${s.notVisited}</strong></div>
    <div class="summary-cell"><span>Time Remaining</span><strong>${formatDuration(examEngine.session.remainingSeconds)}</strong></div>
  `;
  openModal("submitConfirmModal");
}

async function finalizeAndShowResults(autoSubmitted = false) {
  closeModal("submitConfirmModal");
  const attempt = await examEngine.submitExam(autoSubmitted);
  updateActiveExamIndicators(false);
  await refreshDataFromDB();

  if (attempt) {
    state.selectedResultTestId = attempt.testId;
    showToast(
      autoSubmitted ? "Test auto-submitted on timer expiry!" : "Test submitted and saved to IndexedDB!",
      "success"
    );
  }
  switchView("results");
}

// --- 5. Results & Evaluation Workbench ---
function renderResultsAndEvaluation() {
  renderLatestResultSummary();
  renderEvaluationWorkbench();
  renderAttemptHistoryTable();
}

function renderLatestResultSummary() {
  const container = document.getElementById("latestResultContainer");
  const attempt = state.selectedResultTestId
    ? state.attempts.find((a) => a.testId === state.selectedResultTestId)
    : state.attempts[0];

  if (!attempt) {
    container.innerHTML = `
      <div class="empty-state" style="padding: 20px;">
        <h3>No Test Results Yet</h3>
        <p class="muted">Complete a topic test in the CBT Exam Interface to view detailed results and evaluate subjective/coding answers.</p>
      </div>`;
    return;
  }

  // Recompute live counts for this attempt's questions from answersMap so manual grading reflects immediately!
  const qIds = (attempt.questionSnapshots || []).map((s) => s.questionId);
  const qMap = new Map(state.questions.map((q) => [q.id, q]));

  let attempted = 0;
  let unattempted = 0;
  let correct = 0;
  let partial = 0;
  let incorrect = 0;
  let pending = 0;
  let totalMaxMarks = 0;
  let evaluatedMaxMarks = 0;
  let marksObtained = 0;

  for (const qId of qIds) {
    const q = qMap.get(qId);
    if (!q) continue;
    const ans = state.answersMap.get(qId);
    const maxM = getEffectiveMaxMarks(q, ans, state.settings);
    totalMaxMarks += maxM;

    if (isQuestionAttempted(ans)) {
      attempted++;
      const st = ans.evaluationStatus || "pending";
      if (st === "correct") {
        correct++;
        evaluatedMaxMarks += maxM;
        marksObtained += Number(ans.marksObtained ?? maxM);
      } else if (st === "partially_correct") {
        partial++;
        evaluatedMaxMarks += maxM;
        marksObtained += Number(ans.marksObtained ?? 0);
      } else if (st === "incorrect") {
        incorrect++;
        evaluatedMaxMarks += maxM;
      } else {
        pending++;
      }
    } else {
      unattempted++;
      if (q.inputMode === "mcq") evaluatedMaxMarks += maxM;
    }
  }

  const evalScorePct = evaluatedMaxMarks > 0 ? Math.round((marksObtained / evaluatedMaxMarks) * 10000) / 100 : null;
  const totalScorePct = totalMaxMarks > 0 ? Math.round((marksObtained / totalMaxMarks) * 10000) / 100 : 0;

  container.innerHTML = `
    <div class="card-header wrap">
      <div>
        <span class="badge badge-blue">${escapeHtml(attempt.testId)}</span>
        <h3 style="margin-top:6px;">Result: ${escapeHtml(attempt.topicName)}</h3>
        <p class="muted-sm">Submitted ${new Date(attempt.endTime).toLocaleString()} · Time Taken: ${formatDuration(attempt.timeTakenSeconds)}</p>
      </div>
      <div class="btn-row">
        <span class="badge ${evalScorePct !== null && evalScorePct >= 70 ? "badge-green" : "badge-yellow"}">
          Evaluated Score: ${evalScorePct !== null ? `${evalScorePct}%` : "Pending"}
        </span>
      </div>
    </div>

    ${pending > 0 ? `<div class="alert alert-warning" style="margin-bottom:14px;"><strong>${pending} subjective/coding question(s) are pending manual evaluation.</strong> They are excluded from Evaluated Score % until you grade them below.</div>` : ""}

    <div class="kpi-grid">
      <div class="kpi-card"><span>Total Questions</span><strong>${qIds.length}</strong></div>
      <div class="kpi-card accent-blue"><span>Attempted</span><strong>${attempted}</strong></div>
      <div class="kpi-card"><span>Unattempted</span><strong>${unattempted}</strong></div>
      <div class="kpi-card accent-green"><span>Correct</span><strong>${correct}${partial ? ` (+${partial} partial)` : ""}</strong></div>
      <div class="kpi-card accent-red"><span>Incorrect</span><strong>${incorrect}</strong></div>
      <div class="kpi-card accent-yellow"><span>Pending Evaluation</span><strong>${pending}</strong></div>
      <div class="kpi-card"><span>Total Marks</span><strong>${totalMaxMarks}</strong></div>
      <div class="kpi-card accent-green"><span>Marks Obtained</span><strong>${marksObtained} / ${evaluatedMaxMarks} eval</strong></div>
      <div class="kpi-card accent-blue"><span>Evaluated Score %</span><strong>${evalScorePct !== null ? `${evalScorePct}%` : "N/A"}</strong></div>
      <div class="kpi-card"><span>Total Topic Score %</span><strong>${totalScorePct}%</strong></div>
      <div class="kpi-card"><span>Time Taken</span><strong>${formatDuration(attempt.timeTakenSeconds)}</strong></div>
    </div>
  `;
}

function renderEvaluationWorkbench() {
  const topicFilter = document.getElementById("evalTopicFilter")?.value || "ALL";
  const statusFilter = document.getElementById("evalStatusFilter")?.value || "pending";

  const items = state.questions.filter((q) => {
    if (q.inputMode === "mcq") return false;
    if (topicFilter !== "ALL" && q.topicId !== topicFilter) return false;
    const ans = state.answersMap.get(q.id);
    if (!isQuestionAttempted(ans)) return false;
    const st = ans.evaluationStatus || "pending";
    if (statusFilter === "ALL_ATTEMPTED") return true;
    return st === statusFilter;
  });

  const container = document.getElementById("evaluationList");
  if (!items.length) {
    container.innerHTML = `<p class="muted">No ${statusFilter === "pending" ? "pending" : "matching"} subjective or coding answers to display.</p>`;
    return;
  }

  container.innerHTML = items
    .map((q) => {
      const ans = state.answersMap.get(q.id);
      const maxMarks = getEffectiveMaxMarks(q, ans, state.settings);
      const currentObtained = ans.marksObtained ?? 0;
      const evalStatus = ans.evaluationStatus || "pending";
      const kwAnalysis = analyzeAnswerKeywords(q, ans.answer);

      return `
        <div class="eval-card" data-eval-card="${escapeHtml(q.id)}">
          <div class="card-header wrap" style="margin-bottom:0;">
            <div class="btn-row">
              <span class="badge badge-blue">T${q.topicNumber} · ${escapeHtml(q.questionNumber)}</span>
              <span class="badge badge-purple">${escapeHtml(q.questionType)}</span>
              ${getStatusBadgeHtml(evalStatus, ans.markedForRevision)}
            </div>
            <span class="muted-sm">Keyword Match Hint: <strong>${kwAnalysis.coveragePercent}%</strong> (${kwAnalysis.matched.length}/${kwAnalysis.matched.length + kwAnalysis.missing.length} key terms)</span>
          </div>

          <p style="margin:0; font-weight:600;">${escapeHtml(q.prompt)}</p>

          <div class="compare-grid">
            <div class="compare-box">
              <h5>My Answer</h5>
              <pre>${escapeHtml(ans.answer)}</pre>
            </div>
            <div class="compare-box">
              <h5>PDF Reference Answer / Solution (p. ${q.answerPage || "—"})</h5>
              <pre>${escapeHtml(q.correctAnswer)}</pre>
            </div>
          </div>

          ${kwAnalysis.missing.length ? `<div class="muted-sm">Reference terms not seen verbatim in your answer: <code>${escapeHtml(kwAnalysis.missing.slice(0, 8).join(", "))}</code></div>` : ""}

          <div class="eval-controls-row">
            <div class="field">
              <label>Max Marks</label>
              <input type="number" class="input eval-max-input" min="0.5" step="0.5" value="${maxMarks}" />
            </div>
            <div class="field">
              <label>Marks Obtained</label>
              <input type="number" class="input eval-marks-input" min="0" max="${maxMarks}" step="0.5" value="${currentObtained}" />
            </div>
            <div class="field">
              <label>Evaluation Status</label>
              <select class="select eval-status-select">
                <option value="correct" ${evalStatus === "correct" ? "selected" : ""}>Correct</option>
                <option value="partially_correct" ${evalStatus === "partially_correct" ? "selected" : ""}>Partially Correct</option>
                <option value="incorrect" ${evalStatus === "incorrect" ? "selected" : ""}>Incorrect</option>
              </select>
            </div>
            <div class="field">
              <label>Reason / Feedback</label>
              <input type="text" class="input eval-feedback-input" value="${escapeHtml(ans.feedback || "")}" placeholder="Optional self-review note..." />
            </div>
            <div class="btn-row">
              <label class="revision-toggle">
                <input type="checkbox" class="eval-rev-check" ${ans.markedForRevision ? "checked" : ""} />
                <span>Revise</span>
              </label>
              <button class="btn btn-sm btn-success" data-save-eval="${escapeHtml(q.id)}">Save Marks</button>
            </div>
          </div>
        </div>`;
    })
    .join("");
}

function renderAttemptHistoryTable() {
  const tbody = document.getElementById("attemptHistoryBody");
  document.getElementById("attemptHistoryCount").textContent = `${state.attempts.length} Attempts`;

  if (!state.attempts.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No test attempts recorded yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.attempts
    .map((a) => {
      const pct = a.evaluatedScorePercentage !== null ? `${a.evaluatedScorePercentage}%` : "Pending";
      return `
        <tr>
          <td><code>${escapeHtml(a.testId)}</code></td>
          <td>${escapeHtml(a.topicName)}</td>
          <td>${new Date(a.startTime).toLocaleString()}</td>
          <td>${a.attemptedCount} / ${a.totalQuestions} (${a.attemptPercentage}%)</td>
          <td><strong>${a.marksObtained} / ${a.evaluatedMaxMarks || a.totalMaxMarks}</strong> (${pct})</td>
          <td>${a.pendingCount || 0}</td>
          <td>${formatDuration(a.timeTakenSeconds)}</td>
          <td><button class="btn btn-xs btn-outline" data-view-attempt="${escapeHtml(a.testId)}">Inspect</button></td>
        </tr>`;
    })
    .join("");
}

// --- 6. Analytics & Revision ---
function renderAnalyticsView() {
  renderTopicPerformanceBarChart(
    document.getElementById("analyticsTopicsCanvas"),
    state.metrics.topicStats
  );

  const strongEl = document.getElementById("strongTopicsList");
  const weakEl = document.getElementById("weakTopicsList");

  strongEl.innerHTML = state.metrics.strongTopics.length
    ? state.metrics.strongTopics
        .map(
          (t) => `
          <div class="list-row">
            <div>
              <strong>Topic ${t.topicNumber}: ${escapeHtml(t.topicName)}</strong>
              <div class="muted-sm">${t.marksObtained}/${t.evaluatedMaxMarks} evaluated marks · ${t.attemptPercentage}% attempted</div>
            </div>
            <span class="badge badge-green">${t.evaluatedScorePercentage}%</span>
          </div>`
        )
        .join("")
    : `<p class="muted">No topics with evaluated score ≥ 70% yet.</p>`;

  weakEl.innerHTML = state.metrics.weakTopics.length
    ? state.metrics.weakTopics
        .map(
          (t) => `
          <div class="list-row">
            <div>
              <strong>Topic ${t.topicNumber}: ${escapeHtml(t.topicName)}</strong>
              <div class="muted-sm">${t.marksObtained}/${t.evaluatedMaxMarks} evaluated marks · ${t.incorrectCount} incorrect</div>
            </div>
            <div class="btn-row">
              <span class="badge badge-red">${t.evaluatedScorePercentage}%</span>
              <button class="btn btn-xs btn-primary" data-launch-topic="${escapeHtml(t.topicId)}">Practice</button>
            </div>
          </div>`
        )
        .join("")
    : `<p class="muted">No weak topics detected across evaluated answers.</p>`;

  renderRevisionTracker();
}

function getRevisionTabQuestions() {
  const tab = state.revisionTab;
  return state.questions.filter((q) => {
    const ans = state.answersMap.get(q.id);
    const attempted = isQuestionAttempted(ans);
    const st = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");

    if (tab === "incorrect") return st === "incorrect" || st === "partially_correct";
    if (tab === "pending") return st === "pending";
    if (tab === "revision") return Boolean(ans?.markedForRevision);
    if (tab === "unattempted") return !attempted;
    return false;
  });
}

function renderRevisionTracker() {
  const list = getRevisionTabQuestions();
  const container = document.getElementById("revisionTrackerList");
  const practiceBtn = document.getElementById("practiceRevisionSetBtn");
  if (practiceBtn) {
    practiceBtn.disabled = list.length === 0;
    practiceBtn.textContent = `Practice Set (${Math.min(25, list.length)})`;
  }

  if (!list.length) {
    container.innerHTML = `<p class="muted">No questions in this category right now.</p>`;
    return;
  }

  container.innerHTML = list
    .slice(0, 50)
    .map((q) => {
      const ans = state.answersMap.get(q.id);
      const attempted = isQuestionAttempted(ans);
      const evalStatus = ans?.evaluationStatus || (attempted ? "pending" : "unattempted");

      return `
        <div class="eval-card">
          <div class="card-header wrap" style="margin-bottom:0;">
            <div class="btn-row">
              <span class="badge badge-blue">T${q.topicNumber} · ${escapeHtml(q.questionNumber)}</span>
              <span class="badge badge-purple">${escapeHtml(q.questionType)}</span>
              ${getStatusBadgeHtml(evalStatus, ans?.markedForRevision)}
            </div>
            <div class="btn-row">
              <button class="btn btn-xs btn-outline" data-inspect-q="${escapeHtml(q.id)}">Answer Key</button>
              <button class="btn btn-xs btn-primary" data-practice-q="${escapeHtml(q.id)}">Re-attempt</button>
            </div>
          </div>
          <p style="margin:0;">${escapeHtml(q.prompt)}</p>
          ${attempted ? `<div class="muted-sm"><strong>My Answer:</strong> ${escapeHtml(String(ans.answer).slice(0, 180))}${String(ans.answer).length > 180 ? "…" : ""}</div>` : ""}
        </div>`;
    })
    .join("");
}

// --- 7. Settings, Backup & PDF Importer ---
function renderSettingsView() {
  const s = state.settings;
  document.getElementById("setMcqMarks").value = s.defaultMarks.mcq;
  document.getElementById("setCodeMarks").value = s.defaultMarks.code;
  document.getElementById("setTheoryMarks").value = s.defaultMarks.subjective;
  document.getElementById("setMcqMins").value = s.minutesPerMcq;
  document.getElementById("setCodeMins").value = s.minutesPerCode;
  document.getElementById("setTheoryMins").value = s.minutesPerSubjective;
  document.getElementById("lastBackupLabel").textContent =
    `Last JSON backup: ${s.lastBackupAt ? new Date(s.lastBackupAt).toLocaleString() : "Never"}`;
}

// --- Question Detail / Edit Marks Modal ---
function openQuestionDetailModal(questionId) {
  const q = state.questions.find((x) => x.id === questionId);
  if (!q) return;
  const ans = state.answersMap.get(q.id);
  const maxMarks = getEffectiveMaxMarks(q, ans, state.settings);

  document.getElementById("qDetailTitle").textContent = `Topic ${q.topicNumber}: ${q.topicName} (${q.questionNumber})`;
  document.getElementById("qDetailBody").innerHTML = `
    <div class="form-stack">
      <div class="btn-row">
        <span class="badge badge-purple">${escapeHtml(q.questionType)}</span>
        <span class="badge badge-muted">PDF p. ${q.pdfPage || "—"} · Ans p. ${q.answerPage || "—"}</span>
      </div>
      <p style="margin:0; font-weight:600; white-space:pre-wrap;">${escapeHtml(q.prompt)}</p>
      ${q.codeSnippet ? `<pre class="code-snippet"><code>${escapeHtml(q.codeSnippet)}</code></pre>` : ""}
      ${Array.isArray(q.options) ? `<div><strong>Options:</strong><ul>${q.options.map((o) => `<li>(${escapeHtml(o.key)}) ${escapeHtml(o.text)}</li>`).join("")}</ul></div>` : ""}
      <div class="compare-box">
        <h5>Official PDF Answer / Solution</h5>
        <pre>${escapeHtml(q.correctAnswer)}</pre>
        ${q.explanation ? `<p class="muted-sm" style="margin-top:8px;"><strong>Explanation:</strong> ${escapeHtml(q.explanation)}</p>` : ""}
      </div>
      ${ans && isQuestionAttempted(ans) ? `<div class="compare-box"><h5>Your Saved Answer</h5><pre>${escapeHtml(ans.answer)}</pre></div>` : ""}
      <div class="toolbar-row" style="grid-template-columns: 1fr auto;">
        <div class="field">
          <label for="detailMaxMarksInput">Configure Maximum Marks for this Question</label>
          <input type="number" id="detailMaxMarksInput" class="input" min="0.5" step="0.5" value="${maxMarks}" />
        </div>
        <button id="saveQuestionMaxMarksBtn" class="btn btn-primary" style="align-self:end;" data-qid="${escapeHtml(q.id)}">Save Marks</button>
      </div>
    </div>
  `;
  openModal("questionDetailModal");
}

// --- Event Binding ---
function bindEvents() {
  // Navigation
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Mobile drawer
  document.getElementById("openSidebarBtn")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.add("open");
    document.getElementById("sidebarBackdrop")?.classList.remove("hidden");
  });
  document.getElementById("closeSidebarBtn")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.remove("open");
    document.getElementById("sidebarBackdrop")?.classList.add("hidden");
  });
  document.getElementById("sidebarBackdrop")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.remove("open");
    document.getElementById("sidebarBackdrop")?.classList.add("hidden");
  });

  // Theme toggle
  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const next = state.settings.theme === "dark" ? "light" : "dark";
    state.settings = db.saveSettings({ ...state.settings, theme: next });
    applyTheme(next);
    if (state.activeView === "dashboard") renderDashboard();
    if (state.activeView === "analytics") renderAnalyticsView();
  });

  // Topbar resume exam
  document.getElementById("resumeExamBannerBtn")?.addEventListener("click", () => {
    switchView("exam");
  });

  // Excel export buttons
  const handleExcelExport = () => {
    try {
      const filename = exportWorkbookToExcel({
        metrics: state.metrics,
        questions: state.questions,
        answersMap: state.answersMap,
        attempts: state.attempts,
        settings: state.settings
      });
      showToast(`Downloaded Excel workbook: ${filename}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  document.getElementById("quickExcelExportBtn")?.addEventListener("click", handleExcelExport);
  document.getElementById("settingsExportExcelBtn")?.addEventListener("click", handleExcelExport);

  // JSON Backup export
  const handleJsonBackup = async () => {
    try {
      const backup = await db.exportFullBackup();
      state.settings = db.getSettings();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Java_Core_CBT_Backup_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      renderSettingsView();
      showToast("Full JSON backup downloaded!", "success");
    } catch (err) {
      showToast(`Backup failed: ${err.message}`, "error");
    }
  };
  document.getElementById("quickBackupBtn")?.addEventListener("click", handleJsonBackup);
  document.getElementById("settingsBackupJsonBtn")?.addEventListener("click", handleJsonBackup);

  // JSON Backup restore
  document.getElementById("restoreBackupInput")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await db.importFullBackup(parsed);
      state.settings = db.getSettings();
      applyTheme(state.settings.theme);
      await refreshDataFromDB();
      renderAllViews();
      showToast("Backup restored successfully!", "success");
    } catch (err) {
      showToast(`Restore failed: ${err.message}`, "error");
    } finally {
      e.target.value = "";
    }
  });

  // Topic & Question Bank filters
  ["topicSearchInput", "topicStatusFilter", "topicTypeFilter"].forEach((id) => {
    document.getElementById(id)?.addEventListener("input", renderTopicsGrid);
    document.getElementById(id)?.addEventListener("change", renderTopicsGrid);
  });
  ["bankSearchInput", "bankTopicFilter", "bankTypeFilter", "bankEvalFilter"].forEach((id) => {
    document.getElementById(id)?.addEventListener("input", renderQuestionBank);
    document.getElementById(id)?.addEventListener("change", renderQuestionBank);
  });

  // Evaluation filters
  ["evalTopicFilter", "evalStatusFilter"].forEach((id) => {
    document.getElementById(id)?.addEventListener("change", renderEvaluationWorkbench);
  });

  // Revision tabs
  document.getElementById("revisionTabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".tab-btn");
    if (!btn) return;
    document.querySelectorAll("#revisionTabs .tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.revisionTab = btn.dataset.revtab;
    renderRevisionTracker();
  });

  document.getElementById("practiceRevisionSetBtn")?.addEventListener("click", async () => {
    const set = getRevisionTabQuestions().slice(0, 25);
    if (!set.length) return;
    await launchExamWithQuestions({
      topicId: `revision-${state.revisionTab}`,
      topicName: `Revision Practice (${state.revisionTab.toUpperCase()})`,
      sectionFilter: "ALL",
      mode: "revision",
      questionsList: set,
      resumeMode: "fresh"
    });
  });

  // Quick 10-MCQ Mix
  document.getElementById("launchQuickPracticeBtn")?.addEventListener("click", async () => {
    const mcqs = state.questions.filter((q) => q.inputMode === "mcq");
    const shuffled = mcqs.slice().sort(() => Math.random() - 0.5).slice(0, 10);
    await launchExamWithQuestions({
      topicId: "quick-mix",
      topicName: "Quick 10-MCQ Core Java Mix",
      sectionFilter: "A",
      mode: "quick",
      questionsList: shuffled,
      durationMinutes: 10,
      resumeMode: "fresh"
    });
  });

  // Exam Config Modal
  document.getElementById("examSectionSelect")?.addEventListener("change", updateExamConfigDurationEstimate);
  document.getElementById("confirmStartExamBtn")?.addEventListener("click", startConfiguredExam);

  // Modal Close Buttons
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });

  // Exam Controls & Immediate Auto-Save
  const subjInput = document.getElementById("examSubjectiveInput");
  subjInput?.addEventListener("input", async () => {
    await examEngine.saveCurrentAnswer(subjInput.value);
    renderExamPalette();
  });

  const codeInput = document.getElementById("examCodeInput");
  codeInput?.addEventListener("input", async () => {
    updateCodeGutter();
    await examEngine.saveCurrentAnswer(codeInput.value);
    renderExamPalette();
  });
  codeInput?.addEventListener("scroll", () => {
    const gutter = document.getElementById("examCodeGutter");
    if (gutter) gutter.scrollTop = codeInput.scrollTop;
  });
  codeInput?.addEventListener("keydown", async (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const start = codeInput.selectionStart;
      const end = codeInput.selectionEnd;
      codeInput.value = `${codeInput.value.substring(0, start)}    ${codeInput.value.substring(end)}`;
      codeInput.selectionStart = codeInput.selectionEnd = start + 4;
      updateCodeGutter();
      await examEngine.saveCurrentAnswer(codeInput.value);
      renderExamPalette();
    }
  });

  document.getElementById("insertJavaTemplateBtn")?.addEventListener("click", async () => {
    const ta = document.getElementById("examCodeInput");
    if (!ta) return;
    const tpl = `public class Solution {\n    public static void main(String[] args) {\n        \n    }\n}`;
    if (!ta.value.trim() || confirm("Replace current editor text with Java main() boilerplate?")) {
      ta.value = tpl;
      updateCodeGutter();
      await examEngine.saveCurrentAnswer(ta.value);
      renderExamPalette();
    }
  });

  document.getElementById("examRevisionCheckbox")?.addEventListener("change", async (e) => {
    const q = examEngine.getCurrentQuestion();
    if (!q) return;
    const existing = examEngine.answersMap.get(q.id) || {
      questionId: q.id,
      topicId: q.topicId,
      topicName: q.topicName,
      questionNumber: q.questionNumber,
      questionType: q.questionType,
      inputMode: q.inputMode,
      answer: getCurrentEditorValue(),
      status: examEngine.session.statusMap[q.id] || "not_answered",
      maxMarks: getEffectiveMaxMarks(q, null, state.settings),
      marksObtained: 0,
      evaluationStatus: "unattempted"
    };
    existing.markedForRevision = e.target.checked;
    examEngine.answersMap.set(q.id, existing);
    await db.saveAnswer(existing);
    showToast(e.target.checked ? "Question flagged for revision." : "Revision flag removed.", "info");
  });

  document.getElementById("examPrevBtn")?.addEventListener("click", async () => {
    if (!examEngine.session) return;
    await examEngine.goToQuestion(examEngine.session.currentIndex - 1);
    renderExamQuestion();
  });
  document.getElementById("examNextBtn")?.addEventListener("click", async () => {
    if (!examEngine.session) return;
    await examEngine.goToQuestion(examEngine.session.currentIndex + 1);
    renderExamQuestion();
  });
  document.getElementById("examSaveNextBtn")?.addEventListener("click", async () => {
    await examEngine.saveAndNext(getCurrentEditorValue());
    renderExamQuestion();
  });
  document.getElementById("examMarkReviewBtn")?.addEventListener("click", async () => {
    await examEngine.markForReviewAndNext(getCurrentEditorValue());
    renderExamQuestion();
  });
  document.getElementById("examClearBtn")?.addEventListener("click", async () => {
    await examEngine.clearResponse();
    renderExamQuestion();
    showToast("Response cleared.", "info");
  });

  document.getElementById("examPauseBtn")?.addEventListener("click", async () => {
    const paused = await examEngine.togglePause();
    document.getElementById("examPauseBtn").textContent = paused ? "▶ Resume" : "⏸ Pause";
    showToast(paused ? "Exam timer paused." : "Exam timer resumed.", "info");
  });

  document.getElementById("examExitBtn")?.addEventListener("click", async () => {
    await examEngine.exitWithoutSubmitting();
    await refreshDataFromDB();
    switchView("topics");
    showToast("Progress saved. You can resume anytime from the top bar.", "success");
  });

  document.getElementById("examSubmitTopBtn")?.addEventListener("click", openSubmitConfirmationModal);
  document.getElementById("examSubmitSideBtn")?.addEventListener("click", openSubmitConfirmationModal);
  document.getElementById("confirmFinalSubmitBtn")?.addEventListener("click", () => finalizeAndShowResults(false));

  // Settings form
  document.getElementById("settingsForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    state.settings = db.saveSettings({
      ...state.settings,
      defaultMarks: {
        mcq: Number(document.getElementById("setMcqMarks").value) || 1,
        code: Number(document.getElementById("setCodeMarks").value) || 5,
        subjective: Number(document.getElementById("setTheoryMarks").value) || 3
      },
      minutesPerMcq: Number(document.getElementById("setMcqMins").value) || 1,
      minutesPerCode: Number(document.getElementById("setCodeMins").value) || 8,
      minutesPerSubjective: Number(document.getElementById("setTheoryMins").value) || 4
    });
    recomputeMetrics();
    renderAllViews();
    showToast("Preferences saved.", "success");
  });

  // Reset confirmation
  document.getElementById("openResetModalBtn")?.addEventListener("click", () => {
    document.getElementById("resetPhraseInput").value = "";
    openModal("resetConfirmModal");
  });
  document.getElementById("confirmResetBtn")?.addEventListener("click", async () => {
    const val = document.getElementById("resetPhraseInput").value.trim();
    if (val !== "RESET") {
      showToast("Please type RESET exactly to confirm.", "error");
      return;
    }
    examEngine.stopTimer();
    examEngine.session = null;
    updateActiveExamIndicators(false);
    await db.resetProgressOnly();
    await refreshDataFromDB();
    closeModal("resetConfirmModal");
    renderAllViews();
    showToast("All saved answers and test attempts have been cleared.", "warning");
  });

  // PDF / Text / JSON Study Material Importer
  document.getElementById("pdfFileInput")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.name.toLowerCase().endsWith(".json")) {
        const json = JSON.parse(await file.text());
        if (!Array.isArray(json.topics) || !Array.isArray(json.questions)) {
          throw new Error("JSON must contain 'topics' and 'questions' arrays.");
        }
        state.parsedImportData = {
          title: json.title || file.name,
          topics: json.topics,
          questions: json.questions,
          warnings: [],
          summary: {
            totalTopics: json.topics.length,
            totalQuestions: json.questions.length,
            mcqCount: json.questions.filter((q) => q.inputMode === "mcq").length,
            codingCount: json.questions.filter((q) => q.inputMode === "code").length,
            theoryCount: json.questions.filter((q) => q.inputMode === "subjective").length,
            manualReviewCount: json.questions.filter((q) => q.needsManualReview).length
          }
        };
        renderParsedPreview(state.parsedImportData);
        showToast("JSON question bank parsed and ready for import.", "success");
      } else if (file.name.toLowerCase().endsWith(".pdf")) {
        const buf = await file.arrayBuffer();
        const extracted = await extractTextFromPdfBuffer(buf);
        document.getElementById("pdfTextPreview").value = extracted;
        showToast("PDF text extracted! Click 'Analyze & Preview Extraction' to parse questions.", "success");
      } else {
        document.getElementById("pdfTextPreview").value = await file.text();
        showToast("Text loaded. Click 'Analyze & Preview Extraction'.", "info");
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("parseMaterialBtn")?.addEventListener("click", () => {
    const text = document.getElementById("pdfTextPreview").value;
    try {
      const parsed = parseStudyText(text, state.settings.defaultMarks);
      state.parsedImportData = parsed;
      renderParsedPreview(parsed);
      showToast(`Parsed ${parsed.summary.totalTopics} topics & ${parsed.summary.totalQuestions} questions!`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("commitParsedBankBtn")?.addEventListener("click", async () => {
    if (!state.parsedImportData) return;
    const mode = document.getElementById("pdfImportMode").value;
    try {
      if (mode === "replace") {
        await db.replaceQuestionBank(state.parsedImportData);
      } else {
        await db.mergeQuestionsIntoBank(state.parsedImportData.topics, state.parsedImportData.questions);
      }
      await refreshDataFromDB();
      renderAllViews();
      document.getElementById("commitParsedBankBtn").classList.add("hidden");
      showToast("Question bank updated in IndexedDB!", "success");
    } catch (err) {
      showToast(`Import failed: ${err.message}`, "error");
    }
  });

  // Delegated dynamic clicks
  document.addEventListener("click", async (e) => {
    const goto = e.target.closest("[data-goto]");
    if (goto) {
      switchView(goto.dataset.goto);
      return;
    }

    const launchBtn = e.target.closest("[data-launch-topic]");
    if (launchBtn) {
      openExamConfigModal(launchBtn.dataset.launchTopic);
      return;
    }

    const paletteBtn = e.target.closest("[data-palette-idx]");
    if (paletteBtn) {
      const idx = Number(paletteBtn.dataset.paletteIdx);
      await examEngine.goToQuestion(idx);
      renderExamQuestion();
      return;
    }

    const inspectBtn = e.target.closest("[data-inspect-q]");
    if (inspectBtn) {
      openQuestionDetailModal(inspectBtn.dataset.inspectQ);
      return;
    }

    const practiceBtn = e.target.closest("[data-practice-q]");
    if (practiceBtn) {
      const q = state.questions.find((x) => x.id === practiceBtn.dataset.practiceQ);
      if (q) {
        await launchExamWithQuestions({
          topicId: q.topicId,
          topicName: `Single Practice · T${q.topicNumber} ${q.questionNumber}`,
          sectionFilter: q.section,
          mode: "single",
          questionsList: [q],
          resumeMode: "fresh"
        });
      }
      return;
    }

    const viewAttemptBtn = e.target.closest("[data-view-attempt]");
    if (viewAttemptBtn) {
      state.selectedResultTestId = viewAttemptBtn.dataset.viewAttempt;
      switchView("results");
      return;
    }

    const saveEvalBtn = e.target.closest("[data-save-eval]");
    if (saveEvalBtn) {
      const qId = saveEvalBtn.dataset.saveEval;
      const card = saveEvalBtn.closest("[data-eval-card]");
      const q = state.questions.find((x) => x.id === qId);
      if (!q || !card) return;

      const existing = state.answersMap.get(qId);
      const maxMarks = Number(card.querySelector(".eval-max-input").value);
      const marksObtained = Number(card.querySelector(".eval-marks-input").value);
      const evaluationStatus = card.querySelector(".eval-status-select").value;
      const feedback = card.querySelector(".eval-feedback-input").value;
      const markedForRevision = card.querySelector(".eval-rev-check").checked;

      const updated = buildManualEvaluationRecord(q, existing, {
        maxMarks,
        marksObtained,
        evaluationStatus,
        feedback,
        markedForRevision
      });

      await db.saveAnswer(updated);
      await refreshDataFromDB();
      renderResultsAndEvaluation();
      showToast(`Saved evaluation for ${q.questionNumber} (${updated.marksObtained}/${updated.maxMarks} marks).`, "success");
      return;
    }

    if (e.target.id === "saveQuestionMaxMarksBtn") {
      const qId = e.target.dataset.qid;
      const val = Number(document.getElementById("detailMaxMarksInput").value);
      if (!(val > 0)) {
        showToast("Maximum marks must be greater than 0.", "error");
        return;
      }
      const q = state.questions.find((x) => x.id === qId);
      if (q) {
        q.customMaxMarks = val;
        await db.put("questions", q);
        const ans = state.answersMap.get(qId);
        if (ans) {
          ans.maxMarks = val;
          if (ans.evaluationStatus === "correct") ans.marksObtained = val;
          else if (ans.marksObtained > val) ans.marksObtained = val;
          await db.saveAnswer(ans);
        }
        await refreshDataFromDB();
        closeModal("questionDetailModal");
        renderAllViews();
        showToast(`Updated max marks for ${q.questionNumber} to ${val}.`, "success");
      }
    }
  });

  // Auto-sync marks when evaluation status dropdown changes
  document.addEventListener("change", (e) => {
    if (e.target.classList.contains("eval-status-select")) {
      const card = e.target.closest("[data-eval-card]");
      if (!card) return;
      const maxVal = Number(card.querySelector(".eval-max-input").value) || 1;
      const marksInput = card.querySelector(".eval-marks-input");
      if (e.target.value === "correct") marksInput.value = maxVal;
      else if (e.target.value === "incorrect") marksInput.value = 0;
    }
  });

  // Resize charts smoothly
  window.addEventListener("resize", () => {
    if (state.activeView === "dashboard") renderDashboard();
    if (state.activeView === "analytics") renderAnalyticsView();
  });
}

function renderParsedPreview(parsed) {
  const out = document.getElementById("pdfParseOutput");
  const commitBtn = document.getElementById("commitParsedBankBtn");
  out.classList.remove("hidden");
  commitBtn.classList.remove("hidden");

  out.innerHTML = `
    <div class="alert alert-info">
      <strong>Extraction Summary:</strong> ${parsed.summary.totalTopics} Topics · ${parsed.summary.totalQuestions} Questions
      (${parsed.summary.mcqCount} MCQs, ${parsed.summary.codingCount} Coding, ${parsed.summary.theoryCount} Theory)
      ${parsed.summary.manualReviewCount ? `· <strong style="color:var(--danger)">${parsed.summary.manualReviewCount} flagged for manual review</strong>` : ""}
    </div>
    ${parsed.warnings.length ? `<div class="alert alert-warning" style="margin-top:8px;"><strong>Review Notes:</strong><br/>${parsed.warnings.slice(0, 8).map(escapeHtml).join("<br/>")}</div>` : ""}
  `;
}

// --- PWA Registration & Network Indicator ---
function setupPWA() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./service-worker.js").catch((err) => {
      console.warn("Service worker registration skipped:", err);
    });
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    document.getElementById("pwaInstallBtn")?.classList.remove("hidden");
  });

  document.getElementById("pwaInstallBtn")?.addEventListener("click", async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    document.getElementById("pwaInstallBtn")?.classList.add("hidden");
  });

  window.addEventListener("online", updateNetworkIndicator);
  window.addEventListener("offline", updateNetworkIndicator);
}

function updateNetworkIndicator() {
  const online = navigator.onLine;
  const pill = document.getElementById("networkStatusPill");
  const text = document.getElementById("networkStatusText");
  if (!pill || !text) return;
  const dot = pill.querySelector(".status-dot");
  dot.classList.toggle("offline", !online);
  text.textContent = online ? "Online · Offline-Ready PWA" : "Offline Mode Active";
}

initApp();
