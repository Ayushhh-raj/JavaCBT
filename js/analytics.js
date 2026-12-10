/**
 * Analytics & Real Canvas Chart Renderer
 * - Renders high-DPI HTML5 Canvas charts directly from live CBT metrics
 * - No external chart library required (works 100% offline)
 */

function getThemeColors() {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  return {
    text: isDark ? "#e2e8f0" : "#1e293b",
    muted: isDark ? "#94a3b8" : "#64748b",
    grid: isDark ? "rgba(148, 163, 184, 0.16)" : "rgba(100, 116, 139, 0.16)",
    surface: isDark ? "#1e293b" : "#ffffff",
    green: "#16a34a",
    blue: "#2563eb",
    red: "#dc2626",
    yellow: "#eab308",
    purple: "#8b5cf6",
    slate: isDark ? "#475569" : "#cbd5e1"
  };
}

function setupCanvas(canvas, heightPx = 280) {
  if (!canvas) return null;
  const dpr = window.devicePixelRatio || 1;
  const parentWidth = canvas.parentElement ? canvas.parentElement.clientWidth : 520;
  const width = Math.max(280, parentWidth - 4);
  const height = heightPx;

  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

/**
 * Doughnut Chart: Question Status Breakdown (Correct, Partial, Incorrect, Pending, Unattempted)
 */
export function renderStatusDoughnut(canvas, globalStats) {
  const setup = setupCanvas(canvas, 260);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const colors = getThemeColors();

  const segments = [
    { label: "Correct", value: globalStats.correctAnswers, color: colors.green },
    { label: "Partially Correct", value: globalStats.partiallyCorrectAnswers || 0, color: colors.blue },
    { label: "Incorrect", value: globalStats.incorrectAnswers, color: colors.red },
    { label: "Pending Eval", value: globalStats.pendingQuestions, color: colors.yellow },
    { label: "Unattempted", value: globalStats.unattemptedQuestions, color: colors.slate }
  ];

  const total = segments.reduce((s, x) => s + x.value, 0);
  const cx = Math.min(width * 0.34, 135);
  const cy = height / 2;
  const radius = Math.min(cx - 18, height / 2 - 20);
  const innerRadius = radius * 0.58;

  if (total === 0) {
    ctx.fillStyle = colors.muted;
    ctx.font = "14px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No question data available", width / 2, height / 2);
    return;
  }

  let startAngle = -Math.PI / 2;
  for (const seg of segments) {
    if (seg.value <= 0) continue;
    const slice = (seg.value / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, startAngle, startAngle + slice);
    ctx.arc(cx, cy, innerRadius, startAngle + slice, startAngle, true);
    ctx.closePath();
    ctx.fillStyle = seg.color;
    ctx.fill();
    startAngle += slice;
  }

  // Center text
  ctx.fillStyle = colors.text;
  ctx.font = "bold 20px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(`${globalStats.overallAttemptPercentage}%`, cx, cy - 8);
  ctx.fillStyle = colors.muted;
  ctx.font = "11px system-ui, sans-serif";
  ctx.fillText("Attempted", cx, cy + 12);

  // Legend on the right
  const legendX = cx + radius + 28;
  let legendY = cy - ((segments.length - 1) * 28) / 2;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  for (const seg of segments) {
    ctx.fillStyle = seg.color;
    ctx.beginPath();
    ctx.roundRect(legendX, legendY - 6, 12, 12, 3);
    ctx.fill();

    ctx.fillStyle = colors.text;
    ctx.font = "12.5px system-ui, sans-serif";
    ctx.fillText(`${seg.label}: ${seg.value}`, legendX + 20, legendY);
    legendY += 28;
  }
}

/**
 * Grouped Bar Chart: Topic Completion % vs Evaluated Score %
 */
export function renderTopicPerformanceBarChart(canvas, topicStats, maxTopics = 27) {
  const list = topicStats.slice(0, maxTopics);
  const rowHeight = 28;
  const topPad = 36;
  const bottomPad = 24;
  const dynamicHeight = Math.max(280, topPad + bottomPad + list.length * rowHeight);

  const setup = setupCanvas(canvas, dynamicHeight);
  if (!setup) return;
  const { ctx, width } = setup;
  const colors = getThemeColors();

  const labelWidth = Math.min(230, Math.max(130, width * 0.34));
  const rightPad = 54;
  const chartWidth = Math.max(100, width - labelWidth - rightPad);

  // Legend at top
  ctx.font = "12px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillStyle = colors.blue;
  ctx.fillRect(labelWidth, 12, 12, 10);
  ctx.fillStyle = colors.text;
  ctx.fillText("Attempt Completion %", labelWidth + 18, 17);

  ctx.fillStyle = colors.green;
  ctx.fillRect(labelWidth + 165, 12, 12, 10);
  ctx.fillStyle = colors.text;
  ctx.fillText("Evaluated Score %", labelWidth + 183, 17);

  // Vertical grid lines (0%, 25%, 50%, 75%, 100%)
  for (const pct of [0, 25, 50, 75, 100]) {
    const gx = labelWidth + (pct / 100) * chartWidth;
    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(gx, topPad - 6);
    ctx.lineTo(gx, dynamicHeight - bottomPad);
    ctx.stroke();

    ctx.fillStyle = colors.muted;
    ctx.font = "10.5px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(`${pct}%`, gx, dynamicHeight - 10);
  }

  list.forEach((t, idx) => {
    const y = topPad + idx * rowHeight;

    // Topic label (truncated cleanly)
    const rawLabel = `T${t.topicNumber}. ${t.topicName}`;
    const label = rawLabel.length > 30 ? rawLabel.slice(0, 28) + "…" : rawLabel;
    ctx.fillStyle = colors.text;
    ctx.font = "11.5px system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(label, labelWidth - 10, y + 11);

    // Track background
    ctx.fillStyle = colors.grid;
    ctx.fillRect(labelWidth, y + 3, chartWidth, 7);
    ctx.fillRect(labelWidth, y + 13, chartWidth, 7);

    // Attempt % bar
    const attW = (Math.min(100, t.attemptPercentage) / 100) * chartWidth;
    ctx.fillStyle = colors.blue;
    if (attW > 0) ctx.fillRect(labelWidth, y + 3, attW, 7);

    // Evaluated Score % bar (only if evaluatedMaxMarks > 0)
    const evalScore = t.evaluatedScorePercentage;
    if (evalScore !== null) {
      const scoreW = (Math.min(100, evalScore) / 100) * chartWidth;
      ctx.fillStyle = evalScore >= 70 ? colors.green : evalScore >= 40 ? colors.yellow : colors.red;
      if (scoreW > 0) ctx.fillRect(labelWidth, y + 13, scoreW, 7);
    }

    // Right value label
    ctx.fillStyle = colors.muted;
    ctx.font = "10.5px system-ui, sans-serif";
    ctx.textAlign = "left";
    const scoreText = evalScore !== null ? `${Math.round(evalScore)}%` : "—";
    ctx.fillText(`${Math.round(t.attemptPercentage)}% / ${scoreText}`, labelWidth + chartWidth + 6, y + 11);
  });
}

/**
 * Question Type Breakdown Chart (MCQs vs Output/Error vs Coding vs Theory)
 */
export function renderQuestionTypeChart(canvas, questions, answersMap) {
  const setup = setupCanvas(canvas, 240);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const colors = getThemeColors();

  const buckets = [
    { label: "Conceptual MCQ", filter: (q) => q.questionType === "MCQ" || q.questionType === "True/False", color: colors.blue },
    { label: "Output / Error MCQ", filter: (q) => q.questionType === "Output Prediction" || q.questionType === "Error Identification", color: colors.purple },
    { label: "Java Coding", filter: (q) => q.inputMode === "code", color: colors.green },
    { label: "Interview Theory", filter: (q) => q.inputMode === "subjective", color: colors.yellow }
  ];

  const stats = buckets.map((b) => {
    const qs = questions.filter(b.filter);
    const attempted = qs.filter((q) => {
      const a = answersMap.get(q.id);
      return a && String(a.answer || "").trim().length > 0;
    }).length;
    return { ...b, total: qs.length, attempted };
  });

  const padLeft = 140;
  const padRight = 60;
  const chartW = Math.max(100, width - padLeft - padRight);
  const startY = 30;
  const rowGap = 48;

  stats.forEach((s, idx) => {
    const y = startY + idx * rowGap;
    ctx.fillStyle = colors.text;
    ctx.font = "12.5px system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(s.label, padLeft - 12, y + 11);

    ctx.fillStyle = colors.grid;
    ctx.beginPath();
    ctx.roundRect(padLeft, y, chartW, 22, 6);
    ctx.fill();

    const pct = s.total > 0 ? s.attempted / s.total : 0;
    const fillW = Math.max(0, pct * chartW);
    if (fillW > 0) {
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.roundRect(padLeft, y, fillW, 22, 6);
      ctx.fill();
    }

    ctx.fillStyle = colors.text;
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(`${s.attempted}/${s.total}`, padLeft + chartW + 10, y + 11);
  });
}
