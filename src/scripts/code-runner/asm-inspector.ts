import type { AsmLineItem, RunnerStatus } from "./types";
import { compileCppToAssembly, runCppCode } from "./compiler-explorer-engine";
import { renderAsmPaneHtml, renderSourcePaneHtml } from "./asm-highlighter";

const COPY_ICON = `<svg class="size-3.5 inline-block me-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const CHECK_ICON = `<svg class="size-3.5 inline-block me-1 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
const REFRESH_ICON = `<svg class="size-3.5 inline-block me-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
const PLAY_ICON = `<svg class="size-3.5 inline-block me-1 text-emerald-400" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
const FULLSCREEN_ICON = `<svg class="size-3.5 inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;
const EXIT_FULLSCREEN_ICON = `<svg class="size-3.5 inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="10" y1="14" x2="3" y2="21"/></svg>`;
const SPINNER_ICON = `<svg class="size-3.5 inline-block animate-spin text-sky-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>`;

const AUTO_COMPILE_DEBOUNCE_MS = 850;

export interface AsmInspectorOptions {
  originalCode: string;
  getLatestCode?: () => string;
  onSourceChange?: (newCode: string) => void;
  onResetSource?: () => void;
}

export interface AsmInspectorController {
  open: (sourceCode: string, lang: "c" | "cpp") => Promise<void>;
  close: () => void;
  isOpen: () => boolean;
  syncExternalSource: (
    newCode: string,
    options?: { recompile?: boolean }
  ) => void;
}

/**
 * Inserts indentation spaces at the current selection in a textarea.
 */
function insertIndentInTextarea(
  textarea: HTMLTextAreaElement,
  indent = "    "
) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const value = textarea.value;
  textarea.value = value.slice(0, start) + indent + value.slice(end);
  textarea.selectionStart = textarea.selectionEnd = start + indent.length;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Creates and mounts an interactive dual-pane RISC-V 64 Assembly Inspector for a code block.
 * Supports live source editing, debounced assembly recompilation, reset, and execution preview.
 */
export function createAsmInspector(
  wrapper: HTMLElement,
  optionsOrGetter?: AsmInspectorOptions | (() => string)
): AsmInspectorController {
  const opts: AsmInspectorOptions =
    typeof optionsOrGetter === "function"
      ? { originalCode: "", getLatestCode: optionsOrGetter }
      : optionsOrGetter || { originalCode: "" };

  const container = document.createElement("div");
  container.className =
    "asm-inspector-container hidden my-6 rounded-2xl border border-sky-500/30 bg-[#0d1017]/95 text-slate-100 shadow-xl backdrop-blur-md transition-all duration-300 overflow-hidden";

  container.innerHTML = `
    <!-- Inspector Header & Toolbar -->
    <div class="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-800 px-4 py-2.5 text-xs select-none bg-[#111520]">
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex items-center gap-1.5">
          <span class="size-2 rounded-full bg-sky-400 animate-pulse inline-block"></span>
          <span class="font-semibold text-slate-100">RISC-V 64 汇编对照视窗</span>
        </div>
        <span class="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-mono font-medium text-sky-300">
          GCC 14.2 (rv64gc)
        </span>
        <div class="flex items-center gap-1">
          <label class="text-[11px] text-slate-400 hidden sm:inline">优化等级:</label>
          <select class="asm-preset-select rounded-md border border-slate-700 bg-[#171c28] px-2 py-0.5 text-[11px] font-mono text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500/60 cursor-pointer">
            <option value="-O2 -std=c++23 -pthread" selected>-O2 (标准优化)</option>
            <option value="-O3 -std=c++23 -march=rv64gcv -pthread">-O3 + RVV (向量扩展)</option>
            <option value="-O1 -std=c++23 -pthread">-O1 (基础指令)</option>
            <option value="-O0 -std=c++23 -pthread">-O0 (无优化直译)</option>
          </select>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <!-- Mobile View Tabs -->
        <div class="asm-tab-group flex md:hidden items-center p-0.5 rounded-lg bg-[#171c28] border border-slate-700/80 text-[11px]">
          <button type="button" class="tab-btn tab-btn-source px-2 py-0.5 rounded-md font-medium text-sky-300 bg-sky-500/20">源码</button>
          <button type="button" class="tab-btn tab-btn-asm px-2 py-0.5 rounded-md text-slate-400 hover:text-slate-100">汇编</button>
        </div>

        <button type="button" class="btn-run-asm-code inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 hover:border-emerald-400 transition-colors cursor-pointer" title="运行当前源码查看控制台输出 (Ctrl+Shift+Enter)">
          ${PLAY_ICON}<span>运行</span>
        </button>
        <button type="button" class="btn-refresh-asm inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#171c28] px-2.5 py-1 text-xs text-slate-300 hover:text-sky-300 hover:border-sky-500/40 hover:bg-sky-500/10 transition-colors cursor-pointer" title="重新编译并生成汇编 (Ctrl+Enter)">
          ${REFRESH_ICON}<span class="hidden sm:inline">重新生成</span>
        </button>
        <button type="button" class="btn-copy-asm inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#171c28] px-2.5 py-1 text-xs text-slate-300 hover:text-sky-300 hover:border-sky-500/40 hover:bg-sky-500/10 transition-colors cursor-pointer" title="复制 RISC-V 64 汇编代码">
          ${COPY_ICON}<span class="hidden sm:inline">复制汇编</span>
        </button>
        <button type="button" class="btn-fullscreen-asm inline-flex items-center justify-center size-7 rounded-lg border border-slate-700 bg-[#171c28] text-slate-300 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer" title="全屏/最大化沉浸对照">
          ${FULLSCREEN_ICON}
        </button>
        <button type="button" class="btn-close-asm inline-flex items-center justify-center size-7 rounded-lg border border-slate-700 bg-[#171c28] text-slate-300 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer" title="收起汇编视窗">
          ✕
        </button>
      </div>
    </div>

    <!-- Inspector Dual-Pane Body -->
    <div class="asm-split-body grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-800 overflow-hidden font-mono text-xs flex-1 min-h-0">
      <!-- Left Pane: Source View / Live Editor -->
      <div class="source-pane flex flex-col min-w-0 min-h-0 bg-[#0d1017]">
        <div class="pane-header flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 border-b border-slate-800/80 text-[11px] text-slate-400 select-none bg-[#121622]">
          <div class="flex items-center gap-1.5">
            <span class="size-1.5 rounded-full bg-emerald-400 inline-block"></span>
            <span class="font-medium text-slate-200">C/C++ 源码</span>
            <span class="asm-modified-badge hidden rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              已修改
            </span>
          </div>
          <div class="flex items-center gap-1.5">
            <span class="source-mode-hint text-[10px] text-slate-400 hidden lg:inline">悬停高亮对应汇编</span>
            <button type="button" class="btn-toggle-edit-asm rounded-md border border-slate-700 bg-[#171c28] px-2 py-0.5 text-[11px] text-slate-300 hover:text-emerald-300 hover:border-emerald-500/40 hover:bg-emerald-500/10 transition-colors cursor-pointer" title="在视窗内直接修改代码并实时观察汇编与运行变化">
              ✏️ 编辑源码
            </button>
            <button type="button" class="btn-reset-asm-source hidden rounded-md border border-slate-700 bg-[#171c28] px-2 py-0.5 text-[11px] text-slate-300 hover:text-amber-300 hover:border-amber-500/40 hover:bg-amber-500/10 transition-colors cursor-pointer" title="还原为文章原始代码">
              ↺ 恢复
            </button>
          </div>
        </div>

        <!-- Read-only Linked Highlight View -->
        <div class="source-scroll flex-1 overflow-y-auto p-2 max-h-[460px] selection:bg-emerald-500/30">
          <div class="source-content"></div>
        </div>

        <!-- Editable Code View with Line Gutter -->
        <div class="source-editor-wrap hidden flex-1 min-h-0 h-[360px] max-h-[460px] flex overflow-hidden bg-[#0b0e14]">
          <div class="source-editor-gutter w-10 shrink-0 select-none overflow-hidden border-r border-slate-800/80 bg-[#0d1017] py-2 pr-2.5 text-right font-mono text-[11px] leading-[22px] text-slate-500" aria-hidden="true">1</div>
          <textarea
            class="source-editor-textarea flex-1 min-w-0 resize-none bg-transparent py-2 px-3 font-mono text-[12px] leading-[22px] text-[#e3e2e6] outline-none overflow-auto selection:bg-emerald-500/30"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            wrap="off"
            style="tab-size: 4;"
            aria-label="C/C++ 源码编辑器"
          ></textarea>
        </div>
      </div>

      <!-- Right Pane: RISC-V 64 Assembly View -->
      <div class="asm-pane flex flex-col min-w-0 min-h-0 bg-[#0b0e14]">
        <div class="pane-header flex items-center justify-between px-3 py-1.5 border-b border-slate-800/80 text-[11px] text-slate-400 select-none bg-[#121622]">
          <span class="flex items-center gap-1.5 font-medium text-slate-200">
            <span class="size-1.5 rounded-full bg-sky-400 inline-block"></span>
            RISC-V 64 目标汇编
          </span>
          <span class="asm-status-badge text-[10px] font-mono text-slate-400">就绪</span>
        </div>
        <div class="asm-scroll flex-1 overflow-y-auto p-2 max-h-[460px] selection:bg-sky-500/30">
          <div class="asm-content"></div>
        </div>
      </div>
    </div>

    <!-- Integrated Execution Output Drawer -->
    <div class="asm-exec-drawer hidden border-t border-slate-800 bg-[#0a0d13]">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-2 text-xs select-none bg-[#111520]">
        <div class="flex items-center gap-2">
          <span class="asm-exec-indicator size-2.5 rounded-full bg-emerald-500 inline-block"></span>
          <span class="asm-exec-status font-medium text-slate-200">运行就绪</span>
          <span class="rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-slate-300">
            Compiler Explorer (GCC 14.2 执行)
          </span>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" class="btn-clear-asm-exec rounded-md px-2 py-0.5 text-[11px] text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer">
            🗑 清空
          </button>
          <button type="button" class="btn-close-asm-exec rounded-md px-2 py-0.5 text-[11px] text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer">
            ✕ 收起
          </button>
        </div>
      </div>
      <div class="p-3 font-mono text-xs leading-relaxed max-h-[200px] overflow-y-auto selection:bg-emerald-500/30">
        <pre class="asm-exec-output m-0 whitespace-pre-wrap font-mono text-[11.5px] text-[#e3e2e6]"></pre>
      </div>
    </div>
  `;

  wrapper.appendChild(container);

  // Element references
  const selectPreset = container.querySelector(
    ".asm-preset-select"
  ) as HTMLSelectElement;
  const btnRunExec = container.querySelector(
    ".btn-run-asm-code"
  ) as HTMLButtonElement;
  const btnRefresh = container.querySelector(
    ".btn-refresh-asm"
  ) as HTMLButtonElement;
  const btnCopyAsm = container.querySelector(
    ".btn-copy-asm"
  ) as HTMLButtonElement;
  const btnFullscreen = container.querySelector(
    ".btn-fullscreen-asm"
  ) as HTMLButtonElement;
  const btnClose = container.querySelector(
    ".btn-close-asm"
  ) as HTMLButtonElement;

  const sourcePane = container.querySelector(".source-pane") as HTMLElement;
  const asmPane = container.querySelector(".asm-pane") as HTMLElement;
  const sourceContent = container.querySelector(
    ".source-content"
  ) as HTMLElement;
  const asmContent = container.querySelector(".asm-content") as HTMLElement;
  const sourceScroll = container.querySelector(".source-scroll") as HTMLElement;
  const sourceEditorWrap = container.querySelector(
    ".source-editor-wrap"
  ) as HTMLElement;
  const sourceEditorGutter = container.querySelector(
    ".source-editor-gutter"
  ) as HTMLElement;
  const sourceEditorTextarea = container.querySelector(
    ".source-editor-textarea"
  ) as HTMLTextAreaElement;
  const asmScroll = container.querySelector(".asm-scroll") as HTMLElement;
  const asmStatusBadge = container.querySelector(
    ".asm-status-badge"
  ) as HTMLElement;
  const modifiedBadge = container.querySelector(
    ".asm-modified-badge"
  ) as HTMLElement;
  const sourceModeHint = container.querySelector(
    ".source-mode-hint"
  ) as HTMLElement;
  const btnToggleEdit = container.querySelector(
    ".btn-toggle-edit-asm"
  ) as HTMLButtonElement;
  const btnResetSource = container.querySelector(
    ".btn-reset-asm-source"
  ) as HTMLButtonElement;

  const execDrawer = container.querySelector(".asm-exec-drawer") as HTMLElement;
  const execIndicator = container.querySelector(
    ".asm-exec-indicator"
  ) as HTMLElement;
  const execStatus = container.querySelector(".asm-exec-status") as HTMLElement;
  const execOutput = container.querySelector(".asm-exec-output") as HTMLElement;
  const btnClearExec = container.querySelector(
    ".btn-clear-asm-exec"
  ) as HTMLButtonElement;
  const btnCloseExec = container.querySelector(
    ".btn-close-asm-exec"
  ) as HTMLButtonElement;

  const tabBtnSource = container.querySelector(
    ".tab-btn-source"
  ) as HTMLButtonElement;
  const tabBtnAsm = container.querySelector(
    ".tab-btn-asm"
  ) as HTMLButtonElement;

  let baselineOriginalSource = opts.originalCode;
  let currentSource = opts.originalCode;
  let lastCompiledSource = "";
  let currentLang: "c" | "cpp" = "cpp";
  let initializedPresetLang: "c" | "cpp" | null = null;
  let currentAsmText = "";
  let currentAsmLines: AsmLineItem[] = [];
  let isFullscreen = false;
  let isEditingSource = false;
  let isRunningExec = false;
  let activeTab: "source" | "asm" = "source";

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let asmAbortController: AbortController | null = null;
  let execAbortController: AbortController | null = null;

  const updateModifiedState = () => {
    const isModified =
      baselineOriginalSource !== "" && currentSource !== baselineOriginalSource;
    modifiedBadge.classList.toggle("hidden", !isModified);
    btnResetSource.classList.toggle("hidden", !isModified);
  };

  const updateEditorGutter = (code: string) => {
    const lineCount = Math.max(1, code.split(/\r?\n/).length);
    const numbers: string[] = [];
    for (let i = 1; i <= lineCount; i++) {
      numbers.push(String(i));
    }
    sourceEditorGutter.textContent = numbers.join("\n");
  };

  const updateScrollHeights = () => {
    const execOpen = !execDrawer.classList.contains("hidden");
    if (isFullscreen) {
      const reserve = execOpen ? 340 : 145;
      const heightExpr = `calc(100vh - ${reserve}px)`;
      sourceScroll.style.maxHeight = heightExpr;
      asmScroll.style.maxHeight = heightExpr;
      sourceEditorWrap.style.height = heightExpr;
      sourceEditorWrap.style.maxHeight = heightExpr;
    } else {
      sourceScroll.style.maxHeight = "460px";
      asmScroll.style.maxHeight = "460px";
      sourceEditorWrap.style.height = "360px";
      sourceEditorWrap.style.maxHeight = "460px";
    }
  };

  // Tab switching for mobile/tablet
  const updateMobileTabs = () => {
    if (activeTab === "source") {
      sourcePane.classList.remove("hidden");
      asmPane.classList.add("hidden");
      tabBtnSource.className =
        "tab-btn tab-btn-source px-2 py-0.5 rounded-md font-medium text-sky-300 bg-sky-500/20";
      tabBtnAsm.className =
        "tab-btn tab-btn-asm px-2 py-0.5 rounded-md text-slate-400 hover:text-slate-100";
    } else {
      sourcePane.classList.add("hidden");
      asmPane.classList.remove("hidden");
      tabBtnAsm.className =
        "tab-btn tab-btn-asm px-2 py-0.5 rounded-md font-medium text-sky-300 bg-sky-500/20";
      tabBtnSource.className =
        "tab-btn tab-btn-source px-2 py-0.5 rounded-md text-slate-400 hover:text-slate-100";
    }
  };

  tabBtnSource?.addEventListener("click", () => {
    activeTab = "source";
    updateMobileTabs();
  });

  tabBtnAsm?.addEventListener("click", () => {
    activeTab = "asm";
    updateMobileTabs();
  });

  // Responsive tab visibility check
  const handleResize = () => {
    if (window.innerWidth >= 768) {
      sourcePane.classList.remove("hidden");
      asmPane.classList.remove("hidden");
    } else {
      updateMobileTabs();
    }
  };
  window.addEventListener("resize", handleResize);

  // Toggle fullscreen mode
  const toggleFullscreen = () => {
    isFullscreen = !isFullscreen;
    if (isFullscreen) {
      container.classList.add(
        "fixed",
        "inset-0",
        "z-50",
        "rounded-none",
        "border-0",
        "m-0",
        "p-3",
        "sm:p-5",
        "bg-[#0b0e14]/98",
        "flex",
        "flex-col"
      );
      container.classList.remove("my-6", "rounded-2xl");
      btnFullscreen.innerHTML = EXIT_FULLSCREEN_ICON;
      btnFullscreen.title = "退出全屏 (ESC)";
      document.body.style.overflow = "hidden";
    } else {
      container.classList.remove(
        "fixed",
        "inset-0",
        "z-50",
        "rounded-none",
        "border-0",
        "m-0",
        "p-3",
        "sm:p-5",
        "bg-[#0b0e14]/98",
        "flex",
        "flex-col"
      );
      container.classList.add("my-6", "rounded-2xl");
      btnFullscreen.innerHTML = FULLSCREEN_ICON;
      btnFullscreen.title = "全屏/最大化沉浸对照";
      document.body.style.overflow = "";
    }
    updateScrollHeights();
  };

  btnFullscreen?.addEventListener("click", toggleFullscreen);

  // ESC to exit fullscreen
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && isFullscreen) {
      toggleFullscreen();
    }
  });

  // Copy Assembly
  btnCopyAsm?.addEventListener("click", async () => {
    if (!currentAsmText) return;
    await navigator.clipboard.writeText(currentAsmText);
    btnCopyAsm.innerHTML = `${CHECK_ICON}<span class="hidden sm:inline">已复制</span>`;
    setTimeout(() => {
      btnCopyAsm.innerHTML = `${COPY_ICON}<span class="hidden sm:inline">复制汇编</span>`;
    }, 1500);
  });

  // Close inspector
  const close = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    asmAbortController?.abort();
    execAbortController?.abort();
    if (isFullscreen) toggleFullscreen();
    container.classList.add("hidden");
  };
  btnClose?.addEventListener("click", close);

  // Setup Linked Line Highlighting (Source <--> Asm)
  const setupLineHoverLink = () => {
    const asmRows = Array.from(
      asmContent.querySelectorAll<HTMLElement>(".asm-row")
    );
    const sourceRows = Array.from(
      sourceContent.querySelectorAll<HTMLElement>(".source-row")
    );

    const clearHighlights = () => {
      asmRows.forEach(row => {
        row.classList.remove("bg-sky-500/25", "ring-1", "ring-sky-500/50");
      });
      sourceRows.forEach(row => {
        row.classList.remove("bg-sky-500/25", "ring-1", "ring-sky-500/50");
      });
    };

    // Hover over Assembly Line -> highlight Source Line
    asmRows.forEach(row => {
      row.addEventListener("mouseenter", () => {
        clearHighlights();
        row.classList.add("bg-sky-500/25", "ring-1", "ring-sky-500/50");

        const srcLine = row.dataset.sourceLine;
        if (srcLine) {
          const matchSource = sourceContent.querySelector<HTMLElement>(
            `.source-row[data-source-line="${srcLine}"]`
          );
          if (matchSource) {
            matchSource.classList.add(
              "bg-sky-500/25",
              "ring-1",
              "ring-sky-500/50"
            );
          }
        }
      });

      row.addEventListener("mouseleave", clearHighlights);

      row.addEventListener("click", () => {
        const srcLine = row.dataset.sourceLine;
        if (srcLine) {
          const matchSource = sourceContent.querySelector<HTMLElement>(
            `.source-row[data-source-line="${srcLine}"]`
          );
          if (matchSource) {
            matchSource.scrollIntoView({
              behavior: "smooth",
              block: "nearest",
            });
          }
        }
      });
    });

    // Hover over Source Line -> highlight all corresponding Assembly Lines
    sourceRows.forEach(row => {
      row.addEventListener("mouseenter", () => {
        clearHighlights();
        row.classList.add("bg-sky-500/25", "ring-1", "ring-sky-500/50");

        const srcLine = row.dataset.sourceLine;
        if (srcLine) {
          const matchingAsmRows = asmContent.querySelectorAll<HTMLElement>(
            `.asm-row[data-source-line="${srcLine}"]`
          );
          matchingAsmRows.forEach(asmRow => {
            asmRow.classList.add("bg-sky-500/25", "ring-1", "ring-sky-500/50");
          });
        }
      });

      row.addEventListener("mouseleave", clearHighlights);

      row.addEventListener("click", () => {
        const srcLine = row.dataset.sourceLine;
        if (srcLine) {
          const firstAsmRow = asmContent.querySelector<HTMLElement>(
            `.asm-row[data-source-line="${srcLine}"]`
          );
          if (firstAsmRow) {
            firstAsmRow.scrollIntoView({
              behavior: "smooth",
              block: "nearest",
            });
          }
        }
      });
    });
  };

  // Render read-only linked source pane
  const renderSourceView = () => {
    sourceContent.innerHTML = renderSourcePaneHtml(currentSource);
    setupLineHoverLink();
  };

  // Switch between linked view and live editor
  const setEditMode = (editing: boolean) => {
    isEditingSource = editing;
    if (editing) {
      sourceEditorTextarea.value = currentSource;
      updateEditorGutter(currentSource);
      sourceScroll.classList.add("hidden");
      sourceEditorWrap.classList.remove("hidden");
      btnToggleEdit.innerHTML = "👁 对照模式";
      btnToggleEdit.className =
        "btn-toggle-edit-asm rounded-md border border-emerald-500/50 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300 transition-colors cursor-pointer";
      sourceModeHint.textContent = "停止输入自动更新 · Ctrl+Enter 立即生成";
      sourceEditorTextarea.focus();
    } else {
      sourceEditorWrap.classList.add("hidden");
      sourceScroll.classList.remove("hidden");
      renderSourceView();
      btnToggleEdit.innerHTML = "✏️ 编辑源码";
      btnToggleEdit.className =
        "btn-toggle-edit-asm rounded-md border border-slate-700 bg-[#171c28] px-2 py-0.5 text-[11px] text-slate-300 hover:text-emerald-300 hover:border-emerald-500/40 hover:bg-emerald-500/10 transition-colors cursor-pointer";
      sourceModeHint.textContent = "悬停高亮对应汇编";
    }
    updateScrollHeights();
  };

  // Compile and fetch RISC-V 64 assembly (aborts superseded requests)
  const loadAssembly = async () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    asmAbortController?.abort();
    const controller = new AbortController();
    asmAbortController = controller;

    const sourceToCompile = currentSource;
    asmStatusBadge.innerHTML = `${SPINNER_ICON} 生成中...`;

    // Keep previous assembly dimly visible while editing so layout doesn't flash violently
    if (!currentAsmLines.length) {
      asmContent.innerHTML = `
        <div class="flex flex-col items-center justify-center p-8 text-center text-slate-400 font-mono text-xs">
          ${SPINNER_ICON}
          <span class="mt-2 text-slate-200">正在向 Compiler Explorer 请求 RISC-V 64 汇编...</span>
          <span class="text-[11px] text-slate-500 mt-1">${selectPreset.value}</span>
        </div>
      `;
    } else {
      asmContent.classList.add("opacity-60");
    }

    try {
      const result = await compileCppToAssembly(sourceToCompile, currentLang, {
        userArguments: selectPreset.value,
        signal: controller.signal,
      });

      if (result.aborted || controller.signal.aborted) return;
      asmContent.classList.remove("opacity-60");

      lastCompiledSource = sourceToCompile;

      if (result.success && result.asmLines && result.asmLines.length > 0) {
        currentAsmLines = result.asmLines;
        currentAsmText = result.asm || "";
        asmContent.innerHTML = renderAsmPaneHtml(currentAsmLines);
        asmStatusBadge.textContent = `${currentAsmLines.length} 行汇编 (${result.durationMs}ms)`;
        setupLineHoverLink();
      } else if (result.success) {
        currentAsmLines = [];
        currentAsmText = "";
        asmContent.innerHTML = renderAsmPaneHtml([]);
        asmStatusBadge.textContent = `0 行汇编 (${result.durationMs}ms)`;
      } else {
        const errorText =
          result.error || result.stderr || "未能生成汇编代码或编译失败";
        asmStatusBadge.textContent = "编译失败";
        asmContent.innerHTML = `
          <div class="p-4 text-rose-400 font-mono text-xs leading-relaxed whitespace-pre-wrap">
[汇编编译失败]
${errorText}
          </div>
        `;
      }
    } catch (err: any) {
      if (controller.signal.aborted) return;
      asmContent.classList.remove("opacity-60");
      asmStatusBadge.textContent = "异常";
      asmContent.innerHTML = `
        <div class="p-4 text-rose-400 font-mono text-xs whitespace-pre-wrap">
网络或服务请求异常: ${err?.message || String(err)}
        </div>
      `;
    }
  };

  // Execute current source inside the inspector drawer
  const runCodeInInspector = async () => {
    if (isRunningExec) return;
    isRunningExec = true;

    execAbortController?.abort();
    const controller = new AbortController();
    execAbortController = controller;

    execDrawer.classList.remove("hidden");
    updateScrollHeights();

    btnRunExec.innerHTML = `${SPINNER_ICON}<span>运行中...</span>`;
    btnRunExec.disabled = true;

    execIndicator.className =
      "asm-exec-indicator size-2.5 rounded-full bg-amber-500 animate-pulse inline-block";
    execStatus.textContent = "准备运行...";
    execOutput.innerHTML = `<span class="text-slate-400">$ [${currentLang.toUpperCase()}] 编译并运行当前源码...</span>\n`;

    const appendChunk = (chunk: string, isErr: boolean) => {
      const span = document.createElement("span");
      span.className = isErr ? "text-rose-400 font-semibold" : "text-[#e3e2e6]";
      span.textContent = chunk;
      execOutput.appendChild(span);
      execOutput.parentElement?.scrollTo({
        top: execOutput.parentElement.scrollHeight,
        behavior: "smooth",
      });
    };

    const onExecStatus = (status: RunnerStatus, msg: string) => {
      execStatus.textContent = msg;
      if (status === "loading_engine" || status === "running") {
        execIndicator.className =
          "asm-exec-indicator size-2.5 rounded-full bg-amber-500 animate-pulse inline-block";
      } else if (status === "success") {
        execIndicator.className =
          "asm-exec-indicator size-2.5 rounded-full bg-emerald-500 inline-block";
      } else if (status === "error") {
        execIndicator.className =
          "asm-exec-indicator size-2.5 rounded-full bg-rose-500 inline-block";
      }
    };

    try {
      await runCppCode(currentSource, currentLang, {
        signal: controller.signal,
        onStdout: chunk => appendChunk(chunk, false),
        onStderr: chunk => appendChunk(chunk, true),
        onStatusChange: onExecStatus,
      });
    } catch (err: any) {
      if (!controller.signal.aborted) {
        appendChunk(
          "\n执行出现未捕获异常: " + (err?.message || String(err)),
          true
        );
      }
    } finally {
      isRunningExec = false;
      btnRunExec.innerHTML = `${PLAY_ICON}<span>运行</span>`;
      btnRunExec.disabled = false;
    }
  };

  // Schedule debounced recompile after editing
  const scheduleRecompile = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    asmStatusBadge.textContent = "编辑中，即将自动生成...";
    debounceTimer = setTimeout(() => {
      loadAssembly();
    }, AUTO_COMPILE_DEBOUNCE_MS);
  };

  // Editor event listeners
  sourceEditorTextarea.addEventListener("scroll", () => {
    sourceEditorGutter.scrollTop = sourceEditorTextarea.scrollTop;
  });

  sourceEditorTextarea.addEventListener("input", () => {
    currentSource = sourceEditorTextarea.value;
    updateEditorGutter(currentSource);
    updateModifiedState();
    opts.onSourceChange?.(currentSource);
    scheduleRecompile();
  });

  sourceEditorTextarea.addEventListener("keydown", e => {
    if (e.key === "Tab") {
      e.preventDefault();
      insertIndentInTextarea(sourceEditorTextarea);
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "Enter") {
      e.preventDefault();
      runCodeInInspector();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      loadAssembly();
    }
  });

  btnToggleEdit.addEventListener("click", () => {
    const nextEditing = !isEditingSource;
    setEditMode(nextEditing);
    if (!nextEditing && currentSource !== lastCompiledSource) {
      loadAssembly();
    }
  });

  btnResetSource.addEventListener("click", () => {
    if (!baselineOriginalSource) return;
    currentSource = baselineOriginalSource;
    sourceEditorTextarea.value = currentSource;
    updateEditorGutter(currentSource);
    updateModifiedState();
    opts.onResetSource?.();
    if (!isEditingSource) {
      renderSourceView();
    }
    loadAssembly();
  });

  // Re-generate / refresh button
  btnRefresh?.addEventListener("click", async () => {
    if (!isEditingSource && opts.getLatestCode) {
      const latest = opts.getLatestCode();
      if (latest !== currentSource) {
        currentSource = latest;
        updateModifiedState();
      }
      renderSourceView();
    }
    await loadAssembly();
  });

  // Run execution button
  btnRunExec?.addEventListener("click", runCodeInInspector);

  btnClearExec?.addEventListener("click", () => {
    execOutput.innerHTML = "";
  });

  btnCloseExec?.addEventListener("click", () => {
    execDrawer.classList.add("hidden");
    updateScrollHeights();
  });

  // Preset option changed -> recompile
  selectPreset?.addEventListener("change", () => {
    if (currentSource) {
      loadAssembly();
    }
  });

  // Sync external code changes (from the article block editor or reset)
  const syncExternalSource = (
    newCode: string,
    syncOptions: { recompile?: boolean } = {}
  ) => {
    currentSource = newCode;
    updateModifiedState();
    if (isEditingSource) {
      if (sourceEditorTextarea.value !== newCode) {
        sourceEditorTextarea.value = newCode;
        updateEditorGutter(newCode);
      }
    } else if (isOpen()) {
      renderSourceView();
    }

    if (isOpen() && syncOptions.recompile) {
      scheduleRecompile();
    }
  };

  const isOpen = () => !container.classList.contains("hidden");

  // Open inspector method
  const open = async (sourceCode: string, lang: "c" | "cpp") => {
    if (!baselineOriginalSource) {
      baselineOriginalSource = sourceCode;
    }
    currentSource = sourceCode;
    currentLang = lang;

    // Populate preset options only when language changes so user choice persists
    if (initializedPresetLang !== lang) {
      initializedPresetLang = lang;
      if (lang === "c") {
        selectPreset.innerHTML = `
          <option value="-O2 -std=c23 -lm" selected>-O2 (C23 标准优化)</option>
          <option value="-O3 -std=c23 -march=rv64gcv -lm">-O3 + RVV (向量扩展)</option>
          <option value="-O1 -std=c23 -lm">-O1 (基础指令)</option>
          <option value="-O0 -std=c23 -lm">-O0 (无优化直译)</option>
        `;
      } else {
        selectPreset.innerHTML = `
          <option value="-O2 -std=c++23 -pthread" selected>-O2 (C++23 标准优化)</option>
          <option value="-O3 -std=c++23 -march=rv64gcv -pthread">-O3 + RVV (向量扩展)</option>
          <option value="-O1 -std=c++23 -pthread">-O1 (基础指令)</option>
          <option value="-O0 -std=c++23 -pthread">-O0 (无优化直译)</option>
        `;
      }
    }

    updateModifiedState();

    if (isEditingSource) {
      sourceEditorTextarea.value = sourceCode;
      updateEditorGutter(sourceCode);
    } else {
      renderSourceView();
    }

    container.classList.remove("hidden");
    handleResize();
    updateScrollHeights();

    await loadAssembly();
  };

  return {
    open,
    close,
    isOpen,
    syncExternalSource,
  };
}
