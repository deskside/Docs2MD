const MAX_FILES = 20;
const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_TOTAL_SIZE = 300 * 1024 * 1024;
const MAX_FOLDER_DEPTH = 3;
const INVALID_PREFIX = /[<>:"/\\|?*\x00-\x1F]/;

const state = {
  results: [],
  activeId: null,
  settings: loadSettings(),
  pendingFolderItems: [],
  ignoredFolderCount: 0,
};

const els = {
  fileInput: document.querySelector("#fileInput"),
  folderInput: document.querySelector("#folderInput"),
  folderButton: document.querySelector("#folderButton"),
  dropzone: document.querySelector("#dropzone"),
  startButton: document.querySelector("#startButton"),
  downloadZipButton: document.querySelector("#downloadZipButton"),
  clearButton: document.querySelector("#clearButton"),
  statusLine: document.querySelector("#statusLine"),
  results: document.querySelector("#results"),
  settingsButton: document.querySelector("#settingsButton"),
  settingsDialog: document.querySelector("#settingsDialog"),
  folderDialog: document.querySelector("#folderDialog"),
  folderSummary: document.querySelector("#folderSummary"),
  folderList: document.querySelector("#folderList"),
  selectFirstButton: document.querySelector("#selectFirstButton"),
  selectNoneButton: document.querySelector("#selectNoneButton"),
  selectedCount: document.querySelector("#selectedCount"),
  addSelectedButton: document.querySelector("#addSelectedButton"),
  complexTableMode: document.querySelector("#complexTableMode"),
  namingMode: document.querySelector("#namingMode"),
  customPrefix: document.querySelector("#customPrefix"),
  layoutMode: document.querySelector("#layoutMode"),
  showRelativePath: document.querySelector("#showRelativePath"),
  includePathInName: document.querySelector("#includePathInName"),
  zipKeepStructure: document.querySelector("#zipKeepStructure"),
  watermarkScope: document.querySelector("#watermarkScope"),
  customWatermarks: document.querySelector("#customWatermarks"),
  saveSettingsButton: document.querySelector("#saveSettingsButton"),
};

applySettingsToForm();
setupFolderButton();
render();

els.fileInput.addEventListener("change", () => addPlainFiles([...els.fileInput.files]));
els.folderInput.addEventListener("change", () => handleFolderFileList([...els.folderInput.files]));
els.dropzone.addEventListener("dragover", event => {
  event.preventDefault();
  els.dropzone.classList.add("dragover");
});
els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragover"));
els.dropzone.addEventListener("drop", async event => {
  event.preventDefault();
  els.dropzone.classList.remove("dragover");
  await handleDrop(event);
});
els.startButton.addEventListener("click", convertQueue);
els.downloadZipButton.addEventListener("click", downloadZip);
els.clearButton.addEventListener("click", clearAll);
els.settingsButton.addEventListener("click", () => els.settingsDialog.showModal());
els.saveSettingsButton.addEventListener("click", saveSettingsFromForm);
els.folderButton.addEventListener("click", () => els.folderInput.click());
els.selectFirstButton.addEventListener("click", selectFirstFolderItems);
els.selectNoneButton.addEventListener("click", () => {
  state.pendingFolderItems.forEach(item => {
    item.selected = false;
  });
  renderFolderDialog();
});
els.addSelectedButton.addEventListener("click", addSelectedFolderItems);

function loadSettings() {
  const defaults = {
    complexTableMode: "markdown",
    namingMode: "original",
    customPrefix: "",
    layoutMode: "cards",
    showRelativePath: false,
    includePathInName: false,
    zipKeepStructure: true,
    watermarkScope: "pdf",
    customWatermarks: "",
  };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem("docs2md-settings") || "{}") };
  } catch {
    return defaults;
  }
}

function setupFolderButton() {
  if (!("webkitdirectory" in els.folderInput)) {
    els.folderButton.hidden = true;
  }
}

function applySettingsToForm() {
  els.complexTableMode.value = state.settings.complexTableMode;
  els.namingMode.value = state.settings.namingMode;
  els.customPrefix.value = state.settings.customPrefix;
  els.layoutMode.value = state.settings.layoutMode;
  els.showRelativePath.checked = Boolean(state.settings.showRelativePath);
  els.includePathInName.checked = Boolean(state.settings.includePathInName);
  els.zipKeepStructure.checked = Boolean(state.settings.zipKeepStructure);
  els.watermarkScope.value = state.settings.watermarkScope;
  els.customWatermarks.value = state.settings.customWatermarks;
}

function saveSettingsFromForm() {
  const next = {
    complexTableMode: els.complexTableMode.value,
    namingMode: els.namingMode.value,
    customPrefix: els.customPrefix.value.trim(),
    layoutMode: els.layoutMode.value,
    showRelativePath: els.showRelativePath.checked,
    includePathInName: els.includePathInName.checked,
    zipKeepStructure: els.zipKeepStructure.checked,
    watermarkScope: els.watermarkScope.value,
    customWatermarks: els.customWatermarks.value,
  };
  if (next.namingMode === "prefix" && (!next.customPrefix || INVALID_PREFIX.test(next.customPrefix))) {
    alert("自定义前缀不能为空，也不能包含 <>:\"/\\|?* 等文件名非法字符。");
    return;
  }
  state.settings = next;
  const { watermarkScope, customWatermarks, ...persistentSettings } = next;
  localStorage.setItem("docs2md-settings", JSON.stringify(persistentSettings));
  els.settingsDialog.close();
  refreshOutputNames();
  render();
}

function addPlainFiles(files) {
  const records = files.map(file => ({ file, relativePath: file.name }));
  addRecords(records, { source: "files" });
  els.fileInput.value = "";
}

async function handleDrop(event) {
  const items = [...event.dataTransfer.items || []];
  const entries = items.map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  const directories = entries.filter(entry => entry.isDirectory);

  if (directories.length > 1) {
    alert("第一版一次只支持拖入一个文件夹。");
    return;
  }
  if (directories.length === 1) {
    if (state.results.length) {
      alert("上传文件夹前请先清空当前队列。");
      return;
    }
    await handleDirectoryEntry(directories[0]);
    return;
  }

  addPlainFiles([...event.dataTransfer.files]);
}

async function handleDirectoryEntry(directory) {
  updateStatus("正在扫描文件夹...");
  const scan = { records: [], ignored: 0 };
  await readDirectory(directory, directory.name, 0, scan);
  processFolderScan(scan.records, scan.ignored);
}

function handleFolderFileList(files) {
  if (state.results.length) {
    alert("上传文件夹前请先清空当前队列。");
    els.folderInput.value = "";
    return;
  }

  const records = [];
  let ignored = 0;
  for (const file of files) {
    const rawPath = normalizePath(file.webkitRelativePath || file.name);
    const depth = Math.max(1, rawPath.split("/").length - 1);
    if (depth > MAX_FOLDER_DEPTH || !isSupportedFile(file.name)) {
      ignored += 1;
      continue;
    }
    records.push({ file, relativePath: rawPath });
  }
  els.folderInput.value = "";
  processFolderScan(records, ignored);
}

async function readDirectory(directory, path, depth, scan) {
  const entries = await readAllEntries(directory);
  for (const entry of entries) {
    const entryPath = normalizePath(`${path}/${entry.name}`);
    if (entry.isFile) {
      const fileDepth = depth + 1;
      const file = await getEntryFile(entry);
      if (fileDepth > MAX_FOLDER_DEPTH || !isSupportedFile(file.name)) {
        scan.ignored += 1;
        continue;
      }
      scan.records.push({ file, relativePath: entryPath });
    } else if (entry.isDirectory) {
      if (depth + 1 >= MAX_FOLDER_DEPTH) {
        scan.ignored += await countDirectoryEntries(entry);
      } else {
        await readDirectory(entry, entryPath, depth + 1, scan);
      }
    }
  }
}

function readAllEntries(directory) {
  const reader = directory.createReader();
  const entries = [];
  return new Promise((resolve, reject) => {
    const readBatch = () => {
      reader.readEntries(batch => {
        if (!batch.length) {
          resolve(entries);
          return;
        }
        entries.push(...batch);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

function getEntryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function countDirectoryEntries(directory) {
  const entries = await readAllEntries(directory);
  let count = 0;
  for (const entry of entries) {
    if (entry.isFile) {
      count += 1;
    } else if (entry.isDirectory) {
      count += await countDirectoryEntries(entry);
    }
  }
  return count;
}

function processFolderScan(records, ignored) {
  const sorted = records.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "zh-CN"));
  const items = sorted.map(record => ({
    ...record,
    disabledReason: record.file.size > MAX_FILE_SIZE ? "超过 50MB" : "",
    selected: false,
  }));
  const selectable = items.filter(item => !item.disabledReason);

  state.ignoredFolderCount = ignored;
  if (items.length > MAX_FILES || items.some(item => item.disabledReason)) {
    state.pendingFolderItems = items;
    selectFirstFolderItems();
    els.folderDialog.showModal();
    return;
  }

  if (!items.length) {
    updateStatus(`未找到支持的文件，已忽略 ${ignored} 个文件`);
    return;
  }
  if (totalSize(selectable) > MAX_TOTAL_SIZE) {
    state.pendingFolderItems = items;
    selectFirstFolderItems();
    els.folderDialog.showModal();
    return;
  }

  addRecords(selectable, { source: "folder", ignored });
}

function selectFirstFolderItems() {
  let selected = 0;
  for (const item of state.pendingFolderItems) {
    item.selected = !item.disabledReason && selected < MAX_FILES;
    if (item.selected) selected += 1;
  }
  renderFolderDialog();
}

function renderFolderDialog() {
  const selected = state.pendingFolderItems.filter(item => item.selected);
  const selectable = state.pendingFolderItems.filter(item => !item.disabledReason);
  els.folderSummary.textContent = `找到 ${state.pendingFolderItems.length} 个支持文件，忽略 ${state.ignoredFolderCount} 个不支持文件。`;
  els.selectedCount.textContent = `已选择 ${selected.length} / ${Math.min(MAX_FILES, selectable.length)}`;
  els.addSelectedButton.disabled = selected.length === 0;
  els.folderList.innerHTML = state.pendingFolderItems.map((item, index) => `
    <label class="folder-row ${item.disabledReason ? "disabled" : ""}">
      <input type="checkbox" data-folder-index="${index}" ${item.selected ? "checked" : ""} ${item.disabledReason ? "disabled" : ""}>
      <span>${escapeHtml(item.relativePath)}</span>
      <small>${item.disabledReason || formatBytes(item.file.size)}</small>
    </label>
  `).join("");
  els.folderList.querySelectorAll("[data-folder-index]").forEach(input => {
    input.addEventListener("change", () => {
      const item = state.pendingFolderItems[Number(input.dataset.folderIndex)];
      if (input.checked && state.pendingFolderItems.filter(row => row.selected).length >= MAX_FILES) {
        input.checked = false;
        alert("最多只能选择 20 个文件。");
        return;
      }
      item.selected = input.checked;
      renderFolderDialog();
    });
  });
}

function addSelectedFolderItems() {
  const selected = state.pendingFolderItems.filter(item => item.selected);
  if (selected.length > MAX_FILES) {
    alert("最多只能选择 20 个文件。");
    return;
  }
  if (totalSize(selected) > MAX_TOTAL_SIZE) {
    alert("所选文件总大小不能超过 300MB，请减少选择。");
    return;
  }
  addRecords(selected, { source: "folder", ignored: state.ignoredFolderCount });
  state.pendingFolderItems = [];
  els.folderDialog.close();
}

function addRecords(records, options = {}) {
  const accepted = records.filter(record => isSupportedFile(record.file.name));
  const ignored = records.length - accepted.length + (options.ignored || 0);
  if (accepted.length !== records.length && options.source !== "folder") {
    alert("第一版仅支持 PDF 和 .docx 文件。");
  }

  const combined = [...state.results, ...accepted];
  const oversized = accepted.find(record => record.file.size > MAX_FILE_SIZE);

  if (combined.length > MAX_FILES) {
    alert("单次最多上传 20 个文件。");
    return;
  }
  if (oversized) {
    alert(`${oversized.file.name} 超过 50MB 限制。`);
    return;
  }
  if (totalSize(combined) > MAX_TOTAL_SIZE) {
    alert("单次上传总大小不能超过 300MB。");
    return;
  }

  const usedNames = new Map(state.results.map(item => [item.outputName, 1]));
  for (const record of accepted) {
    const item = {
      id: crypto.randomUUID(),
      file: record.file,
      relativePath: normalizePath(record.relativePath || record.file.name),
      status: "waiting",
      markdown: "",
      error: null,
      outputName: "",
    };
    item.outputName = makeOutputName(item, usedNames);
    state.results.push(item);
  }
  state.activeId ||= state.results[0]?.id || null;
  if (options.source === "folder") {
    updateStatus(`已加入 ${accepted.length} 个文件，忽略 ${ignored} 个文件`);
  }
  render();
}

async function convertQueue() {
  if (!state.results.length) return;
  els.startButton.disabled = true;
  refreshOutputNames();

  for (const item of state.results) {
    if (item.status === "done") continue;
    item.status = "working";
    item.error = null;
    updateStatus(`正在转换：${displayName(item)}`);
    render();

    try {
      const content = await fileToBase64(item.file);
      const response = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: item.file.name,
          content,
          settings: state.settings,
        }),
      });
      const payload = await response.json();
      if (!payload.ok) throw payload.error;
      item.markdown = payload.result.markdown;
      item.status = "done";
    } catch (error) {
      item.status = "error";
      item.error = normalizeError(error);
    }
    render();
  }

  updateStatus("转换队列已完成");
  els.startButton.disabled = false;
  render();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject({ message: "浏览器读取文件失败。", stage: "上传阶段", suggestion: "请重新选择文件。" });
    reader.readAsDataURL(file);
  });
}

function normalizeError(error) {
  if (error && typeof error === "object") {
    return {
      message: error.message || "转换失败。",
      stage: error.stage || "转换阶段",
      suggestion: error.suggestion || "请检查文件后重试。",
    };
  }
  return { message: "转换失败。", stage: "转换阶段", suggestion: "解析失败，可能原因是文件内容损坏或结构暂不支持。" };
}

function render() {
  const done = state.results.filter(item => item.status === "done").length;
  const total = state.results.length;
  els.startButton.disabled = !total || state.results.some(item => item.status === "working");
  els.downloadZipButton.disabled = done === 0;
  els.clearButton.disabled = total === 0;
  if (!total) {
    updateStatus("等待选择文件");
  } else if (!els.statusLine.textContent || els.statusLine.textContent === "等待选择文件") {
    updateStatus(total ? `已选择 ${total} 个文件，已完成 ${done} 个` : "等待选择文件");
  }

  els.results.className = `results ${state.settings.layoutMode}`;
  if (!total) {
    els.results.innerHTML = "";
    return;
  }

  if (state.settings.layoutMode === "split") {
    renderSplit();
  } else {
    els.results.innerHTML = state.results.map(renderCard).join("");
    bindResultActions();
  }
}

function renderSplit() {
  state.activeId ||= state.results[0].id;
  const active = state.results.find(item => item.id === state.activeId) || state.results[0];
  els.results.innerHTML = `
    <aside class="file-list">
      ${state.results.map(item => `
        <button class="file-item ${item.id === active.id ? "active" : ""}" data-select="${item.id}" type="button">
          ${escapeHtml(displayName(item))}
          <span class="badge ${item.status === "done" ? "done" : item.status === "error" ? "error" : ""}">${statusText(item.status)}</span>
        </button>
      `).join("")}
    </aside>
    <div>${renderCard(active)}</div>
  `;
  document.querySelectorAll("[data-select]").forEach(button => {
    button.addEventListener("click", () => {
      state.activeId = button.dataset.select;
      render();
    });
  });
  bindResultActions();
}

function renderCard(item) {
  return `
    <article class="result-card" data-id="${item.id}">
      <header class="result-head">
        <div class="result-title">
          <strong>${escapeHtml(displayName(item))}</strong>
          <span class="meta">${escapeHtml(item.outputName)} · ${formatBytes(item.file.size)}</span>
        </div>
        <div class="actions">
          <span class="badge ${item.status === "done" ? "done" : item.status === "error" ? "error" : ""}">${statusText(item.status)}</span>
          <button type="button" data-download="${item.id}" ${item.status !== "done" ? "disabled" : ""}>下载 MD</button>
        </div>
      </header>
      ${renderBody(item)}
    </article>
  `;
}

function renderBody(item) {
  if (item.status === "error") {
    return `
      <div class="panel error-detail">
        <strong>${escapeHtml(item.error.stage)}：${escapeHtml(item.error.message)}</strong>
        <p>${escapeHtml(item.error.suggestion)}</p>
      </div>
    `;
  }
  if (item.status !== "done") {
    return `<div class="panel">${statusText(item.status)}</div>`;
  }
  return `
    <div class="tabs">
      <button class="active" type="button" data-tab="source">Markdown</button>
      <button type="button" data-tab="preview">预览</button>
    </div>
    <div class="panel source-panel"><pre class="markdown-source">${escapeHtml(item.markdown)}</pre></div>
    <div class="panel preview-panel" hidden><div class="preview">${renderMarkdown(item.markdown)}</div></div>
  `;
}

function bindResultActions() {
  document.querySelectorAll("[data-download]").forEach(button => {
    button.addEventListener("click", () => {
      const item = state.results.find(result => result.id === button.dataset.download);
      if (item) downloadText(item.outputName, item.markdown);
    });
  });
  document.querySelectorAll(".result-card").forEach(card => {
    card.querySelectorAll("[data-tab]").forEach(button => {
      button.addEventListener("click", () => {
        card.querySelectorAll("[data-tab]").forEach(tab => tab.classList.toggle("active", tab === button));
        card.querySelector(".source-panel").hidden = button.dataset.tab !== "source";
        card.querySelector(".preview-panel").hidden = button.dataset.tab !== "preview";
      });
    });
  });
}

function renderMarkdown(markdown) {
  const lines = markdown.split(/\r?\n/);
  const output = [];
  let inTable = false;
  let inList = false;

  const closeBlocks = () => {
    if (inTable) output.push("</tbody></table>");
    if (inList) output.push("</ul>");
    inTable = false;
    inList = false;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      closeBlocks();
      continue;
    }
    if (/^<!--.*-->$/.test(line.trim())) {
      closeBlocks();
      output.push(`<p>${escapeHtml(line)}</p>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      closeBlocks();
      const level = heading[1].length;
      output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    if (/^\|.+\|$/.test(line) && /^\|\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(lines[index + 1] || "")) {
      closeBlocks();
      inTable = true;
      output.push("<table><thead><tr>");
      splitTable(line).forEach(cell => output.push(`<th>${inlineMarkdown(cell)}</th>`));
      output.push("</tr></thead><tbody>");
      index += 1;
      continue;
    }
    if (inTable && /^\|.+\|$/.test(line)) {
      output.push("<tr>");
      splitTable(line).forEach(cell => output.push(`<td>${inlineMarkdown(cell)}</td>`));
      output.push("</tr>");
      continue;
    }
    if (/^(\d+\.|-)\s+/.test(line)) {
      if (!inList) {
        closeBlocks();
        inList = true;
        output.push("<ul>");
      }
      output.push(`<li>${inlineMarkdown(line.replace(/^(\d+\.|-)\s+/, ""))}</li>`);
      continue;
    }
    closeBlocks();
    output.push(`<p>${inlineMarkdown(line)}</p>`);
  }
  closeBlocks();
  return output.join("");
}

function splitTable(line) {
  return line.replace(/^\||\|$/g, "").split("|").map(cell => cell.trim().replace(/\\\|/g, "|"));
}

function inlineMarkdown(text) {
  return escapeHtml(text);
}

function refreshOutputNames() {
  const usedNames = new Map();
  for (const item of state.results) {
    item.outputName = makeOutputName(item, usedNames);
  }
}

function makeOutputName(item, usedNames = new Map()) {
  const baseName = item.file.name.replace(/\.[^.]+$/, "");
  const sourceBase = state.settings.includePathInName ? safePathBase(item.relativePath) : baseName;
  const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
  let name = `${sourceBase}.md`;

  if (state.settings.namingMode === "timestamp") name = `${sourceBase}_${timestamp}.md`;
  if (state.settings.namingMode === "prefix") name = `${state.settings.customPrefix}_${sourceBase}.md`;
  if (state.settings.namingMode === "dedupe") name = dedupeName(name, usedNames);

  if (state.settings.namingMode !== "dedupe") {
    usedNames.set(name, (usedNames.get(name) || 0) + 1);
  }
  return name;
}

function dedupeName(name, usedNames) {
  const count = usedNames.get(name) || 0;
  usedNames.set(name, count + 1);
  if (count === 0) return name;
  return name.replace(/\.md$/i, `_${count + 1}.md`);
}

function safePathBase(relativePath) {
  return normalizePath(relativePath)
    .replace(/\.[^.]+$/, "")
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "") || "converted";
}

function displayName(item) {
  return state.settings.showRelativePath ? item.relativePath : item.file.name;
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

async function downloadZip() {
  const doneItems = state.results.filter(item => item.status === "done");
  if (!doneItems.length) return;

  const usedZipNames = new Map();
  const files = doneItems.map(item => ({
    name: zipPathForItem(item, usedZipNames),
    text: item.markdown,
  }));
  const zipBytes = buildZip(files);
  const blob = new Blob([zipBytes], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "docs2md_results.zip";
  link.click();
  URL.revokeObjectURL(url);
}

function zipPathForItem(item, usedZipNames) {
  if (state.settings.zipKeepStructure && item.relativePath.includes("/")) {
    const folder = item.relativePath.split("/").slice(0, -1).join("/");
    return `${folder}/${item.outputName}`;
  }
  return dedupeZipName(item.outputName, usedZipNames);
}

function dedupeZipName(name, usedNames) {
  const count = usedNames.get(name) || 0;
  usedNames.set(name, count + 1);
  if (count === 0) return name;
  return name.replace(/\.md$/i, `_${count + 1}.md`);
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const name = utf8(file.name);
    const data = utf8(file.text);
    const crc = crc32(data);
    const local = concatBytes([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), name, data,
    ]);
    const central = concatBytes([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name,
    ]);
    localParts.push(local);
    centralParts.push(central);
    offset += local.length;
  }

  const central = concatBytes(centralParts);
  const end = concatBytes([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(central.length), u32(offset), u16(0),
  ]);
  return concatBytes([...localParts, central, end]);
}

function utf8(text) {
  return new TextEncoder().encode(text);
}

function u16(value) {
  return new Uint8Array([value & 255, (value >> 8) & 255]);
}

function u32(value) {
  return new Uint8Array([value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255]);
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function crc32(data) {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ -1) >>> 0;
}

function clearAll() {
  if (!state.results.length) return;
  if (!confirm("确认清空上传文件、转换结果和页面列表吗？")) return;
  state.results = [];
  state.activeId = null;
  render();
}

function isSupportedFile(name) {
  return /\.(pdf|docx)$/i.test(name);
}

function totalSize(items) {
  return items.reduce((sum, item) => sum + item.file.size, 0);
}

function normalizePath(path) {
  return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function statusText(status) {
  return {
    waiting: "等待转换",
    working: "转换中",
    done: "已完成",
    error: "转换失败",
  }[status] || status;
}

function updateStatus(text) {
  els.statusLine.textContent = text;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}
