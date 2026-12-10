/**
 * IndexedDB & LocalStorage Persistence Layer for Java Core CBT System
 * Primary store: IndexedDB ("JavaCoreCBT_DB")
 * Lightweight settings: LocalStorage ("javacore_cbt_settings")
 */

const DB_NAME = "JavaCoreCBT_DB";
const DB_VERSION = 1;
const SETTINGS_KEY = "javacore_cbt_settings";

const DEFAULT_SETTINGS = {
  theme: "light",
  defaultMarks: {
    mcq: 1,
    code: 5,
    subjective: 3
  },
  minutesPerMcq: 1,
  minutesPerCode: 8,
  minutesPerSubjective: 4,
  autoSaveToast: false,
  lastBackupAt: null
};

class CBTDatabase {
  constructor() {
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("topics")) {
          db.createObjectStore("topics", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("questions")) {
          const qStore = db.createObjectStore("questions", { keyPath: "id" });
          qStore.createIndex("topicId", "topicId", { unique: false });
          qStore.createIndex("inputMode", "inputMode", { unique: false });
        }
        if (!db.objectStoreNames.contains("answers")) {
          const aStore = db.createObjectStore("answers", { keyPath: "questionId" });
          aStore.createIndex("topicId", "topicId", { unique: false });
          aStore.createIndex("evaluationStatus", "evaluationStatus", { unique: false });
        }
        if (!db.objectStoreNames.contains("attempts")) {
          const attStore = db.createObjectStore("attempts", { keyPath: "testId" });
          attStore.createIndex("topicId", "topicId", { unique: false });
          attStore.createIndex("startTime", "startTime", { unique: false });
        }
        if (!db.objectStoreNames.contains("activeExam")) {
          db.createObjectStore("activeExam", { keyPath: "key" });
        }
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        this.db.onversionchange = () => {
          this.db.close();
          this.db = null;
        };
        resolve(this.db);
      };

      request.onerror = () => {
        reject(request.error || new Error("Failed to open IndexedDB"));
      };
    });
  }

  async _tx(storeNames, mode = "readonly") {
    const db = await this.open();
    return db.transaction(storeNames, mode);
  }

  async getAll(storeName) {
    const tx = await this._tx(storeName, "readonly");
    const store = tx.objectStore(storeName);
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async get(storeName, key) {
    const tx = await this._tx(storeName, "readonly");
    const store = tx.objectStore(storeName);
    return new Promise((resolve, reject) => {
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async put(storeName, value) {
    const tx = await this._tx(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    return new Promise((resolve, reject) => {
      const req = store.put(value);
      req.onsuccess = () => resolve(value);
      req.onerror = () => reject(req.error);
    });
  }

  async putMany(storeName, items, clearFirst = false) {
    const tx = await this._tx(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    if (clearFirst) {
      store.clear();
    }
    for (const item of items) {
      store.put(item);
    }
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(items.length);
      tx.onerror = () => reject(tx.error);
    });
  }

  async delete(storeName, key) {
    const tx = await this._tx(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    return new Promise((resolve, reject) => {
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async clearStore(storeName) {
    const tx = await this._tx(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    return new Promise((resolve, reject) => {
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // --- Settings (LocalStorage) ---
  getSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return structuredClone(DEFAULT_SETTINGS);
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        defaultMarks: {
          ...DEFAULT_SETTINGS.defaultMarks,
          ...(parsed.defaultMarks || {})
        }
      };
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  saveSettings(settings) {
    const merged = {
      ...DEFAULT_SETTINGS,
      ...settings,
      defaultMarks: {
        ...DEFAULT_SETTINGS.defaultMarks,
        ...(settings.defaultMarks || {})
      }
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
    return merged;
  }

  // --- Question Bank Seeding & Loading ---
  async ensureSeeded(seedUrl = "./data/questions.json") {
    await this.open();
    const existingTopics = await this.getAll("topics");
    const existingQuestions = await this.getAll("questions");

    if (existingTopics.length > 0 && existingQuestions.length > 0) {
      const meta = await this.get("meta", "bankInfo");
      return {
        seededFromFile: false,
        meta: meta ? meta.value : null,
        topics: existingTopics.sort((a, b) => a.topicNumber - b.topicNumber),
        questions: existingQuestions.sort((a, b) => a.orderIndex - b.orderIndex)
      };
    }

    const res = await fetch(seedUrl);
    if (!res.ok) {
      throw new Error(`Failed to load question bank (${res.status})`);
    }
    const data = await res.json();
    await this.replaceQuestionBank(data);
    return {
      seededFromFile: true,
      meta: {
        title: data.title,
        sourcePages: data.sourcePages,
        version: data.version,
        summary: data.summary
      },
      topics: data.topics,
      questions: data.questions
    };
  }

  async replaceQuestionBank(data) {
    const metaEntry = {
      key: "bankInfo",
      value: {
        title: data.title || "Core Java CBT Question Bank",
        sourcePages: data.sourcePages || 0,
        version: data.version || "1.0.0",
        summary: data.summary || {
          totalTopics: (data.topics || []).length,
          totalQuestions: (data.questions || []).length
        },
        updatedAt: new Date().toISOString()
      }
    };
    await this.put("meta", metaEntry);
    await this.putMany("topics", data.topics || [], true);
    await this.putMany("questions", data.questions || [], true);
  }

  async mergeQuestionsIntoBank(newTopics, newQuestions) {
    const existingTopics = await this.getAll("topics");
    const existingQuestions = await this.getAll("questions");

    const topicMap = new Map(existingTopics.map((t) => [t.id, t]));
    for (const t of newTopics) {
      topicMap.set(t.id, t);
    }
    const qMap = new Map(existingQuestions.map((q) => [q.id, q]));
    let maxOrder = existingQuestions.reduce((m, q) => Math.max(m, q.orderIndex || 0), 0);
    for (const q of newQuestions) {
      if (!qMap.has(q.id)) {
        maxOrder++;
        q.orderIndex = q.orderIndex || maxOrder;
      }
      qMap.set(q.id, q);
    }

    const mergedTopics = Array.from(topicMap.values()).sort((a, b) => a.topicNumber - b.topicNumber);
    const mergedQuestions = Array.from(qMap.values()).sort((a, b) => a.orderIndex - b.orderIndex);

    // Recompute topic counts
    for (const t of mergedTopics) {
      const tqs = mergedQuestions.filter((q) => q.topicId === t.id);
      t.counts = {
        mcq: tqs.filter((q) => q.inputMode === "mcq").length,
        coding: tqs.filter((q) => q.inputMode === "code").length,
        theory: tqs.filter((q) => q.inputMode === "subjective").length,
        total: tqs.length
      };
    }

    await this.replaceQuestionBank({
      title: "Core Java – Custom & Merged Question Bank",
      version: "1.0.0",
      summary: {
        totalTopics: mergedTopics.length,
        totalQuestions: mergedQuestions.length,
        mcqCount: mergedQuestions.filter((q) => q.inputMode === "mcq").length,
        codingCount: mergedQuestions.filter((q) => q.inputMode === "code").length,
        theoryCount: mergedQuestions.filter((q) => q.inputMode === "subjective").length
      },
      topics: mergedTopics,
      questions: mergedQuestions
    });

    return { topics: mergedTopics, questions: mergedQuestions };
  }

  // --- Answers ---
  async getAllAnswersMap() {
    const list = await this.getAll("answers");
    const map = new Map();
    for (const item of list) {
      map.set(item.questionId, item);
    }
    return map;
  }

  async saveAnswer(record) {
    const clean = {
      ...record,
      timestamp: record.timestamp || new Date().toISOString()
    };
    return this.put("answers", clean);
  }

  // --- Attempts ---
  async getAllAttempts() {
    const list = await this.getAll("attempts");
    return list.sort((a, b) => new Date(b.startTime) - new Date(a.startTime));
  }

  async saveAttempt(attempt) {
    return this.put("attempts", attempt);
  }

  // --- Active Exam Session ---
  async getActiveExam() {
    const row = await this.get("activeExam", "current");
    return row ? row.session : null;
  }

  async saveActiveExam(session) {
    return this.put("activeExam", { key: "current", session });
  }

  async clearActiveExam() {
    return this.delete("activeExam", "current");
  }

  // --- Full Backup & Restore ---
  async exportFullBackup() {
    const [meta, topics, questions, answers, attempts, activeExam] = await Promise.all([
      this.getAll("meta"),
      this.getAll("topics"),
      this.getAll("questions"),
      this.getAll("answers"),
      this.getAll("attempts"),
      this.getAll("activeExam")
    ]);

    const settings = this.getSettings();
    settings.lastBackupAt = new Date().toISOString();
    this.saveSettings(settings);

    return {
      app: "JavaCoreCBT",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      settings,
      data: {
        meta,
        topics,
        questions,
        answers,
        attempts,
        activeExam
      }
    };
  }

  async importFullBackup(backupObj) {
    if (!backupObj || backupObj.app !== "JavaCoreCBT" || !backupObj.data) {
      throw new Error("Invalid backup file format. Expected a JavaCoreCBT JSON backup.");
    }

    const { meta, topics, questions, answers, attempts, activeExam } = backupObj.data;

    if (Array.isArray(topics) && topics.length > 0 && Array.isArray(questions) && questions.length > 0) {
      await this.putMany("meta", meta || [], true);
      await this.putMany("topics", topics, true);
      await this.putMany("questions", questions, true);
    }
    if (Array.isArray(answers)) {
      await this.putMany("answers", answers, true);
    }
    if (Array.isArray(attempts)) {
      await this.putMany("attempts", attempts, true);
    }
    if (Array.isArray(activeExam)) {
      await this.putMany("activeExam", activeExam, true);
    }
    if (backupObj.settings) {
      this.saveSettings(backupObj.settings);
    }
    return true;
  }

  async resetProgressOnly() {
    await this.clearStore("answers");
    await this.clearStore("attempts");
    await this.clearStore("activeExam");
  }
}

export const db = new CBTDatabase();
