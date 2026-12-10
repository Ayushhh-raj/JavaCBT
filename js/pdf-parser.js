/**
 * Client-Side PDF & Study Material Parser for Java Core CBT System
 * - Works completely offline in modern browsers (uses native DecompressionStream for PDF FlateDecode streams)
 * - Extracts topics, MCQs (Q#), Programming questions (P#), Theory questions (Th#), and answer keys
 * - Marks any incomplete/unmatched question or answer with needsManualReview = true
 */

/**
 * Extract readable text from a PDF ArrayBuffer offline using PDF stream decoding.
 * Supports uncompressed text streams and FlateDecode (zlib) compressed streams.
 */
export async function extractTextFromPdfBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const latin1 = new TextDecoder("latin1").decode(bytes);

  if (!latin1.startsWith("%PDF-")) {
    throw new Error("The selected file does not have a valid PDF header.");
  }

  const chunks = [];
  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)endstream/g;
  let match;

  while ((match = streamRegex.exec(latin1)) !== null) {
    const dict = match[1];
    const rawStreamStr = match[2];

    // Skip image/font binary streams
    if (/\/Subtype\s*\/Image/i.test(dict)) continue;

    let streamText = "";
    const isFlate = /\/FlateDecode/i.test(dict);

    if (isFlate && typeof DecompressionStream !== "undefined") {
      try {
        const startOffset = match.index + match[0].indexOf(rawStreamStr);
        const rawBytes = bytes.slice(startOffset, startOffset + rawStreamStr.length);
        // Trim trailing \r or \n before endstream if present
        let endTrim = rawBytes.length;
        if (endTrim > 0 && rawBytes[endTrim - 1] === 10) endTrim--;
        if (endTrim > 0 && rawBytes[endTrim - 1] === 13) endTrim--;

        const ds = new DecompressionStream("deflate");
        const writer = ds.writable.getWriter();
        writer.write(rawBytes.slice(0, endTrim));
        writer.close();
        const decompressed = await new Response(ds.readable).arrayBuffer();
        streamText = new TextDecoder("latin1").decode(decompressed);
      } catch {
        // Fallback: some PDF streams use raw deflate without zlib header or unsupported filters
        continue;
      }
    } else if (!isFlate) {
      streamText = rawStreamStr;
    }

    if (streamText) {
      const extracted = extractTextOperators(streamText);
      if (extracted.trim()) chunks.push(extracted);
    }
  }

  const fullText = chunks.join("\n").replace(/\r\n/g, "\n").trim();
  if (!fullText) {
    throw new Error(
      "Could not extract text from this PDF (it may be scanned images or use an unsupported PDF stream filter). You can paste the text or upload a .txt / .json file instead."
    );
  }
  return fullText;
}

function extractTextOperators(content) {
  const lines = [];
  // Match text blocks between BT and ET
  const btRegex = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch;
  while ((btMatch = btRegex.exec(content)) !== null) {
    const block = btMatch[1];
    const tokens = [];
    // Match (...) Tj or [(...)] TJ
    const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
    let tMatch;
    while ((tMatch = tjRegex.exec(block)) !== null) {
      if (tMatch[1] !== undefined) {
        tokens.push(unescapePdfLiteral(tMatch[1]));
      } else if (tMatch[2] !== undefined) {
        const innerRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
        let inner;
        let part = "";
        while ((inner = innerRegex.exec(tMatch[2])) !== null) {
          part += unescapePdfLiteral(inner[1]);
        }
        tokens.push(part);
      }
    }
    const line = tokens.join("").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

function unescapePdfLiteral(str) {
  return str
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

/**
 * Parse raw study-material text into structured topics and questions.
 * Detects:
 * - Topic headings: "Topic N: Title" or "Topic N – Title"
 * - MCQs: Q1., Q2., ... with (a)-(d) options
 * - Programming questions: P1., P2., ...
 * - Theory questions: Th1., Th2., ...
 * - True/False, Fill in the Blanks, Output Prediction, Error Identification heuristics
 */
export function parseStudyText(rawText, defaultMarks = { mcq: 1, code: 5, subjective: 3 }) {
  if (!rawText || !rawText.trim()) {
    throw new Error("Input text is empty.");
  }

  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/g, ""));

  const topics = [];
  const questions = [];
  const warnings = [];

  let currentTopic = null;
  let currentSection = "A";
  let currentQuestion = null;
  let answerMode = null; // null | "mcq_key" | "program_sol" | "theory_ans"

  const mcqAnswers = new Map();     // key: `${topicNum}-${qNum}` -> { opt, explanation }
  const programSolutions = new Map(); // key: `${topicNum}-${pNum}` -> code
  const theoryAnswers = new Map();  // key: `${topicNum}-${thNum}` -> text

  let activeAnswerTopic = null;
  let activeAnswerKey = null;
  let activeAnswerBuffer = [];

  const flushAnswerBuffer = () => {
    if (!activeAnswerKey || !activeAnswerTopic) return;
    const text = activeAnswerBuffer.join("\n").trim();
    const mapKey = `${activeAnswerTopic}-${activeAnswerKey}`;
    if (answerMode === "program_sol" && text) {
      programSolutions.set(mapKey, text);
    } else if (answerMode === "theory_ans" && text) {
      theoryAnswers.set(mapKey, text);
    }
    activeAnswerKey = null;
    activeAnswerBuffer = [];
  };

  const flushQuestion = () => {
    if (!currentQuestion || !currentTopic) return;
    const q = currentQuestion;
    q.prompt = q.promptLines.join("\n").trim();
    delete q.promptLines;

    if (q.inputMode === "mcq") {
      if (q.options.length < 2) {
        q.needsManualReview = true;
        warnings.push(`${q.id}: MCQ has fewer than 2 options.`);
      }
      // Classify special MCQ subtypes
      if (/^output of:/i.test(q.prompt) || /what is returned/i.test(q.prompt)) {
        q.questionType = "Output Prediction";
      } else if (/what happens here/i.test(q.prompt) || /error/i.test(q.prompt)) {
        q.questionType = "Error Identification";
      } else if (
        q.options.length === 2 &&
        q.options.some((o) => /^true$/i.test(o.text)) &&
        q.options.some((o) => /^false$/i.test(o.text))
      ) {
        q.questionType = "True/False";
      }
    } else if (/_{3,}|\bfill in the blank/i.test(q.prompt)) {
      q.questionType = "Fill in the Blanks";
    }

    if (q.prompt) {
      questions.push(q);
    }
    currentQuestion = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || /^Page \d+$/i.test(line) || /^Core Java\s*[–-]\s*Interview Notebook$/i.test(line)) {
      continue;
    }

    // Detect Answer Sections
    if (/^Answer Key\s*[–-]\s*MCQs/i.test(line)) {
      flushQuestion();
      flushAnswerBuffer();
      answerMode = "mcq_key";
      continue;
    }
    if (/^Program Solutions/i.test(line)) {
      flushQuestion();
      flushAnswerBuffer();
      answerMode = "program_sol";
      continue;
    }
    if (/^Theory Answers/i.test(line)) {
      flushQuestion();
      flushAnswerBuffer();
      answerMode = "theory_ans";
      continue;
    }

    // Topic heading inside answer sections vs main body
    const topicMatch = line.match(/^Topic\s+(\d+)\s*[:–-]\s*(.+)$/i);
    if (topicMatch) {
      const tNum = parseInt(topicMatch[1], 10);
      const tName = topicMatch[2].trim();

      if (answerMode) {
        flushAnswerBuffer();
        activeAnswerTopic = tNum;
      } else {
        flushQuestion();
        currentTopic = topics.find((t) => t.topicNumber === tNum);
        if (!currentTopic) {
          currentTopic = {
            id: `topic-${tNum}`,
            topicNumber: tNum,
            name: tName,
            pageRange: "",
            sections: [],
            counts: { mcq: 0, coding: 0, theory: 0, total: 0 }
          };
          topics.push(currentTopic);
        }
      }
      continue;
    }

    // Answer mode parsing
    if (answerMode === "mcq_key") {
      const keyMatch = line.match(/^(Q\d+)\s+\(([a-d])\)\s*(.*)$/i);
      if (keyMatch && activeAnswerTopic) {
        mcqAnswers.set(`${activeAnswerTopic}-${keyMatch[1].toUpperCase()}`, {
          opt: keyMatch[2].toLowerCase(),
          explanation: keyMatch[3].trim()
        });
      }
      continue;
    }

    if (answerMode === "program_sol" || answerMode === "theory_ans") {
      const itemMatch =
        answerMode === "program_sol"
          ? line.match(/^(P\d+)\.\s*(.*)$/)
          : line.match(/^(Th\d+)\.\s*(.*)$/);
      if (itemMatch && activeAnswerTopic) {
        flushAnswerBuffer();
        activeAnswerKey = itemMatch[1];
        continue;
      }
      if (activeAnswerKey) {
        activeAnswerBuffer.push(lines[i]);
      }
      continue;
    }

    // Skip index lines before Topic 1
    if (!currentTopic) continue;

    // Section headers
    if (/^Section\s+A\b/i.test(line)) {
      flushQuestion();
      currentSection = "A";
      continue;
    }
    if (/^Section\s+B\b|^Programming Questions$/i.test(line)) {
      flushQuestion();
      currentSection = "B";
      continue;
    }
    if (/^Section\s+C\b/i.test(line)) {
      flushQuestion();
      currentSection = "C";
      continue;
    }

    // Question headers: Q1., P1., Th1.
    const qMatch = line.match(/^(Q\d+|P\d+|Th\d+)\.\s*(.+)$/);
    if (qMatch) {
      flushQuestion();
      const qNum = qMatch[1];
      const promptFirstLine = qMatch[2].trim();
      const isMcq = /^Q/i.test(qNum);
      const isProg = /^P/i.test(qNum);
      const inputMode = isMcq ? "mcq" : isProg ? "code" : "subjective";
      const section = isMcq ? "A" : isProg ? "B" : "C";

      if (!currentTopic.sections.includes(section)) {
        currentTopic.sections.push(section);
      }

      currentQuestion = {
        id: `t${currentTopic.topicNumber}-${qNum}`,
        orderIndex: questions.length + 1,
        topicId: currentTopic.id,
        topicNumber: currentTopic.topicNumber,
        topicName: currentTopic.name,
        section,
        questionNumber: qNum,
        questionType: isMcq ? "MCQ" : isProg ? "Java Coding" : "Descriptive",
        inputMode,
        promptLines: [promptFirstLine],
        codeSnippet: null,
        options: isMcq ? [] : null,
        correctOption: null,
        correctAnswer: "",
        explanation: null,
        defaultMarks: defaultMarks[inputMode] || 1,
        needsManualReview: false
      };
      continue;
    }

    // Options (a) .. (d)
    const optMatch = line.match(/^\(([a-d])\)\s*(.+)$/i);
    if (optMatch && currentQuestion && currentQuestion.inputMode === "mcq") {
      currentQuestion.options.push({
        key: optMatch[1].toLowerCase(),
        text: optMatch[2].trim()
      });
      continue;
    }

    // Continuation lines for current question
    if (currentQuestion) {
      currentQuestion.promptLines.push(lines[i]);
    }
  }

  flushQuestion();
  flushAnswerBuffer();

  // Attach parsed answers & flag missing answers for manual review
  for (const q of questions) {
    const key = `${q.topicNumber}-${q.questionNumber}`;
    if (q.inputMode === "mcq") {
      const ans = mcqAnswers.get(key);
      if (ans) {
        q.correctOption = ans.opt;
        const matchedOpt = q.options.find((o) => o.key === ans.opt);
        q.correctAnswer = matchedOpt ? `(${ans.opt}) ${matchedOpt.text}` : `(${ans.opt})`;
        q.explanation = ans.explanation || null;
      } else {
        q.needsManualReview = true;
        q.correctAnswer = "[Pending Answer Key - Needs Manual Review]";
        warnings.push(`${q.id}: No MCQ answer key found.`);
      }
    } else if (q.inputMode === "code") {
      const sol = programSolutions.get(key);
      if (sol) {
        q.correctAnswer = sol;
      } else {
        q.needsManualReview = true;
        q.correctAnswer = "// Solution not extracted - review manually";
        warnings.push(`${q.id}: No program solution matched.`);
      }
    } else {
      const th = theoryAnswers.get(key);
      if (th) {
        q.correctAnswer = th;
      } else {
        q.needsManualReview = true;
        q.correctAnswer = "[Theory answer not extracted - review manually]";
        warnings.push(`${q.id}: No theory answer matched.`);
      }
    }
  }

  // Recompute counts
  for (const t of topics) {
    const tqs = questions.filter((q) => q.topicId === t.id);
    t.counts = {
      mcq: tqs.filter((q) => q.inputMode === "mcq").length,
      coding: tqs.filter((q) => q.inputMode === "code").length,
      theory: tqs.filter((q) => q.inputMode === "subjective").length,
      total: tqs.length
    };
  }

  if (topics.length === 0 || questions.length === 0) {
    throw new Error("No topics or questions matched the expected format (Topic N, Q1./P1./Th1.).");
  }

  return {
    title: "Parsed Core Java Study Material",
    topics,
    questions,
    warnings,
    summary: {
      totalTopics: topics.length,
      totalQuestions: questions.length,
      mcqCount: questions.filter((q) => q.inputMode === "mcq").length,
      codingCount: questions.filter((q) => q.inputMode === "code").length,
      theoryCount: questions.filter((q) => q.inputMode === "subjective").length,
      manualReviewCount: questions.filter((q) => q.needsManualReview).length
    }
  };
}
