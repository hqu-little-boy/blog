import { runPythonCode, getPyodide } from "./pyodide-engine";
import { runCppCode } from "./compiler-explorer-engine";
import {
  createAsmInspector,
  type AsmInspectorController,
} from "./asm-inspector";
import { escapeHtml } from "./asm-highlighter";
import type { SupportedLanguage, RunnerStatus } from "./types";

const PLAY_ICON = `<svg class="size-3.5 inline-block me-1 text-emerald-500 dark:text-emerald-400" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
const SPINNER_ICON = `<svg class="size-3.5 inline-block me-1 animate-spin text-amber-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>`;
const ASM_ICON = `<svg class="size-3.5 inline-block me-1 text-sky-500 dark:text-sky-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>`;
const EDIT_ICON = `<svg class="size-3.5 inline-block me-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

/**
 * Determine supported language from codeblock metadata or class.
 */
function detectLanguage(codeBlock: HTMLElement): SupportedLanguage | null {
  const langAttr = (
    codeBlock.getAttribute("data-language") || ""
  ).toLowerCase();
  const classList = codeBlock.className.toLowerCase();

  if (
    langAttr === "python" ||
    langAttr === "py" ||
    classList.includes("language-python") ||
    classList.includes("language-py")
  ) {
    return "python";
  }
  if (
    langAttr === "cpp" ||
    langAttr === "c++" ||
    classList.includes("language-cpp") ||
    classList.includes("language-c++")
  ) {
    return "cpp";
  }
  if (
    langAttr === "c" ||
    classList.includes("language-c ") ||
    classList.endsWith("language-c")
  ) {
    return "c";
  }

  return null;
}

/**
 * Extract pure plain text from code block.
 */
function getCodeText(codeBlock: HTMLElement): string {
  const codeEl = codeBlock.querySelector("code");
  return codeEl?.textContent || codeBlock.textContent || "";
}

/**
 * Auto-adjust textarea height to fit content within reasonable bounds.
 */
function resizeEditorTextarea(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  const nextHeight = Math.max(100, Math.min(520, textarea.scrollHeight + 4));
  textarea.style.height = `${nextHeight}px`;
}

/**
 * Mount runner/assembly buttons and terminal console to eligible code blocks.
 */
export function setupInteractiveCodeBlocks() {
  const codeBlocks = Array.from(
    document.querySelectorAll<HTMLElement>(
      "pre:not(.mermaid):not(.diagram-source-pre)"
    )
  );

  for (const codeBlock of codeBlocks) {
    if (codeBlock.dataset.runnerAttached === "true") continue;

    const lang = detectLanguage(codeBlock);
    if (!lang) continue;

    codeBlock.dataset.runnerAttached = "true";

    // Ensure codeBlock has a relative wrapper container
    let wrapper = codeBlock.parentElement;
    const isAlreadyWrapped =
      wrapper &&
      (wrapper.classList.contains("code-block-wrapper") ||
        wrapper.style.position === "relative");

    if (!isAlreadyWrapped || !wrapper) {
      wrapper = document.createElement("div");
      wrapper.className = "code-block-wrapper relative my-6";
      codeBlock.parentNode?.insertBefore(wrapper, codeBlock);
      wrapper.appendChild(codeBlock);
    } else {
      wrapper.classList.add("code-block-wrapper");
    }

    const hostWrapper = wrapper;

    // Read inline CSS variables directly without forcing layout reflow via getComputedStyle
    const inlineStyle = codeBlock.getAttribute("style") || "";
    const hasFileNameOffset =
      codeBlock.style.getPropertyValue("--file-name-offset").trim() !== "" ||
      inlineStyle.includes("--file-name-offset");
    const topClass = hasFileNameOffset
      ? "top-(--file-name-offset)"
      : "-top-3.5";

    // Create Action Buttons Container
    const actionsContainer = document.createElement("div");
    actionsContainer.className = `code-runner-actions absolute end-20 ${topClass} flex items-center gap-1.5 z-10`;

    const isCppOrC = lang === "cpp" || lang === "c";

    const editActionBtn = document.createElement("button");
    editActionBtn.type = "button";
    editActionBtn.className =
      "edit-code-action-btn rounded-full border border-border/80 bg-surface/95 dark:bg-surface px-2.5 py-0.5 text-xs font-medium text-muted-foreground shadow-xs hover:border-accent/40 hover:bg-accent/15 hover:text-accent transition-all duration-200 hidden md:inline-flex items-center select-none cursor-pointer";
    editActionBtn.title = "直接编辑代码块试验修改效果";
    editActionBtn.innerHTML = `${EDIT_ICON}<span>编辑</span>`;
    actionsContainer.appendChild(editActionBtn);

    let asmInspector: AsmInspectorController | null = null;
    let asmBtn: HTMLButtonElement | null = null;

    if (isCppOrC) {
      asmBtn = document.createElement("button");
      asmBtn.type = "button";
      asmBtn.className =
        "asm-code-btn rounded-full border border-sky-500/50 bg-surface/95 dark:bg-surface px-2.5 py-0.5 text-xs font-medium text-sky-600 dark:text-sky-400 shadow-xs hover:bg-sky-500/15 hover:border-sky-500 transition-all duration-200 inline-flex items-center select-none cursor-pointer";
      asmBtn.innerHTML = `${ASM_ICON}<span class="hidden sm:inline">展示汇编 (RISC-V 64)</span><span class="sm:hidden">汇编</span>`;
      actionsContainer.appendChild(asmBtn);
    }

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className =
      "run-code-btn rounded-full border border-emerald-500/50 bg-surface/95 dark:bg-surface px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 shadow-xs hover:bg-emerald-500/15 hover:border-emerald-500 transition-all duration-200 inline-flex items-center select-none cursor-pointer";

    const labelText = lang === "python" ? "运行 (Pyodide)" : "运行 (执行输出)";
    runBtn.innerHTML = `${PLAY_ICON}<span class="hidden sm:inline">${labelText}</span><span class="sm:hidden">运行</span>`;
    actionsContainer.appendChild(runBtn);

    codeBlock.appendChild(actionsContainer);

    // Single source of truth for this code block's source & editing state
    const codeEl = codeBlock.querySelector("code");
    const originalCode = getCodeText(codeBlock);
    const originalCodeHtml = codeEl ? codeEl.innerHTML : "";
    let currentCode = originalCode;

    let consoleContainer: HTMLElement | null = null;
    let btnConsoleEdit: HTMLButtonElement | null = null;
    let editorTextarea: HTMLTextAreaElement | null = null;
    let isEditing = false;
    let isRunning = false;

    const renderCodeElContent = (code: string) => {
      if (!codeEl) return;
      if (code === originalCode && originalCodeHtml) {
        codeEl.innerHTML = originalCodeHtml;
        return;
      }
      const lines = code.split(/\r?\n/);
      codeEl.innerHTML = lines
        .map(line => `<span class="line">${escapeHtml(line)}</span>`)
        .join("\n");
    };

    const updateEditButtonsUI = () => {
      const isModified = currentCode !== originalCode;
      if (isEditing) {
        editActionBtn.innerHTML = `💾 <span>完成</span>`;
        editActionBtn.classList.add(
          "border-accent/60",
          "text-accent",
          "bg-accent/10"
        );
        if (btnConsoleEdit) {
          btnConsoleEdit.innerHTML = "💾 完成编辑";
          btnConsoleEdit.classList.add("text-accent", "font-medium");
        }
      } else {
        editActionBtn.innerHTML = isModified
          ? `${EDIT_ICON}<span>编辑</span><span class="ms-1 size-1.5 rounded-full bg-amber-500 inline-block" title="代码已修改"></span>`
          : `${EDIT_ICON}<span>编辑</span>`;
        editActionBtn.classList.remove(
          "border-accent/60",
          "text-accent",
          "bg-accent/10"
        );
        if (btnConsoleEdit) {
          btnConsoleEdit.innerHTML = isModified
            ? "✏️ 编辑代码 (已修改)"
            : "✏️ 编辑代码";
          btnConsoleEdit.classList.remove("text-accent", "font-medium");
        }
      }
    };

    const syncCode = (
      newCode: string,
      source: "block-editor" | "asm-inspector" | "reset"
    ) => {
      currentCode = newCode;
      renderCodeElContent(newCode);

      if (source !== "block-editor" && editorTextarea) {
        if (editorTextarea.value !== newCode) {
          editorTextarea.value = newCode;
          if (isEditing) resizeEditorTextarea(editorTextarea);
        }
      }

      if (source !== "asm-inspector" && asmInspector?.isOpen()) {
        asmInspector.syncExternalSource(newCode, {
          recompile: source === "block-editor" || source === "reset",
        });
      }

      updateEditButtonsUI();
    };

    const ensureEditorTextarea = (): HTMLTextAreaElement => {
      if (editorTextarea) return editorTextarea;

      editorTextarea = document.createElement("textarea");
      editorTextarea.className =
        "code-block-editor hidden w-full min-w-0 flex-1 bg-transparent font-mono text-[inherit] leading-[inherit] text-inherit resize-none outline-none ring-2 ring-accent/50 rounded-lg p-1.5 -m-1.5 selection:bg-accent/25 overflow-auto";
      editorTextarea.spellcheck = false;
      editorTextarea.autocomplete = "off";
      editorTextarea.setAttribute("autocapitalize", "off");
      editorTextarea.setAttribute("wrap", "off");
      editorTextarea.style.tabSize = "4";
      editorTextarea.setAttribute(
        "aria-label",
        `${lang.toUpperCase()} 代码编辑器`
      );

      editorTextarea.addEventListener("input", () => {
        if (!editorTextarea) return;
        resizeEditorTextarea(editorTextarea);
        syncCode(editorTextarea.value, "block-editor");
      });

      editorTextarea.addEventListener("keydown", e => {
        if (!editorTextarea) return;
        if (e.key === "Tab") {
          e.preventDefault();
          const start = editorTextarea.selectionStart;
          const end = editorTextarea.selectionEnd;
          const val = editorTextarea.value;
          const indent = "    ";
          editorTextarea.value = val.slice(0, start) + indent + val.slice(end);
          editorTextarea.selectionStart = editorTextarea.selectionEnd =
            start + indent.length;
          editorTextarea.dispatchEvent(new Event("input", { bubbles: true }));
        } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          handleRun();
        } else if (e.altKey && e.key === "Enter" && isCppOrC) {
          e.preventDefault();
          openOrRefreshAsm();
        }
      });

      if (codeEl && codeEl.parentNode === codeBlock) {
        codeBlock.insertBefore(editorTextarea, codeEl.nextSibling);
      } else {
        codeBlock.appendChild(editorTextarea);
      }

      return editorTextarea;
    };

    const setBlockEditMode = (editing: boolean) => {
      if (!codeEl) return;
      isEditing = editing;
      const textarea = ensureEditorTextarea();

      if (editing) {
        textarea.value = currentCode;
        codeEl.classList.add("hidden");
        textarea.classList.remove("hidden");
        resizeEditorTextarea(textarea);
        textarea.focus();
      } else {
        textarea.classList.add("hidden");
        codeEl.classList.remove("hidden");
        renderCodeElContent(currentCode);
      }

      updateEditButtonsUI();
    };

    const resetToOriginalCode = () => {
      syncCode(originalCode, "reset");
      if (isEditing) {
        setBlockEditMode(false);
      }
      if (consoleContainer) {
        const statusEl =
          consoleContainer.querySelector<HTMLElement>(".status-text");
        if (statusEl) statusEl.innerText = "代码已还原";
      }
    };

    function ensureConsole() {
      if (consoleContainer) {
        return {
          consoleContainer,
          statusIndicator: consoleContainer.querySelector(
            ".status-indicator"
          ) as HTMLElement,
          statusText: consoleContainer.querySelector(
            ".status-text"
          ) as HTMLElement,
          engineBadge: consoleContainer.querySelector(
            ".engine-badge"
          ) as HTMLElement,
          terminalOutput: consoleContainer.querySelector(
            ".terminal-output"
          ) as HTMLElement,
        };
      }

      consoleContainer = document.createElement("div");
      consoleContainer.className =
        "code-runner-console hidden mt-2 mb-6 rounded-2xl border border-border/80 bg-surface-container-low/95 dark:bg-surface-container-low/80 p-4 shadow-sm backdrop-blur-md transition-all duration-300";

      consoleContainer.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2.5 mb-2.5 text-xs select-none">
          <div class="flex items-center gap-2">
            <span class="status-indicator size-2.5 rounded-full bg-emerald-500 inline-block transition-colors"></span>
            <span class="status-text font-medium text-foreground/90">控制台就绪</span>
            <span class="engine-badge rounded-md px-1.5 py-0.5 text-[10px] font-mono font-semibold tracking-wider text-muted-foreground bg-muted/60">
              ${lang === "python" ? "Pyodide WASM (客户端算力)" : "Compiler Explorer (云端编译器)"}
            </span>
          </div>
          <div class="flex items-center gap-1.5 text-xs">
            <button type="button" class="btn-edit-code rounded-lg px-2 py-0.5 text-muted-foreground hover:text-accent hover:bg-muted/60 transition-colors cursor-pointer" title="直接在上方修改代码试验不同参数 (Ctrl+Enter 运行)">
              ✏️ 编辑代码
            </button>
            <button type="button" class="btn-reset-code rounded-lg px-2 py-0.5 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer" title="还原代码为原文">
              ↺ 恢复
            </button>
            <button type="button" class="btn-clear-output rounded-lg px-2 py-0.5 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer" title="清空输出内容">
              🗑 清空
            </button>
            <button type="button" class="btn-close-console rounded-lg px-2 py-0.5 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer" title="收起控制台">
              ✕ 收起
            </button>
          </div>
        </div>
        <div class="terminal-body relative rounded-xl bg-[#0f1115] text-[#e3e2e6] p-3.5 font-mono text-xs leading-relaxed max-h-[360px] overflow-y-auto selection:bg-emerald-500/30">
          <pre class="terminal-output m-0 whitespace-pre-wrap font-mono text-[11.5px]"></pre>
        </div>
      `;

      hostWrapper.appendChild(consoleContainer);

      const statusIndicator = consoleContainer.querySelector(
        ".status-indicator"
      ) as HTMLElement;
      const statusText = consoleContainer.querySelector(
        ".status-text"
      ) as HTMLElement;
      const engineBadge = consoleContainer.querySelector(
        ".engine-badge"
      ) as HTMLElement;
      const terminalOutput = consoleContainer.querySelector(
        ".terminal-output"
      ) as HTMLElement;
      btnConsoleEdit = consoleContainer.querySelector(
        ".btn-edit-code"
      ) as HTMLButtonElement;
      const btnReset = consoleContainer.querySelector(
        ".btn-reset-code"
      ) as HTMLButtonElement;
      const btnClear = consoleContainer.querySelector(
        ".btn-clear-output"
      ) as HTMLButtonElement;
      const btnClose = consoleContainer.querySelector(
        ".btn-close-console"
      ) as HTMLButtonElement;

      // Clear output
      btnClear?.addEventListener("click", () => {
        if (terminalOutput) terminalOutput.innerHTML = "";
      });

      // Close console
      btnClose?.addEventListener("click", () => {
        consoleContainer?.classList.add("hidden");
      });

      // Toggle editable code
      btnConsoleEdit?.addEventListener("click", () => {
        setBlockEditMode(!isEditing);
      });

      // Reset code to initial
      btnReset?.addEventListener("click", resetToOriginalCode);

      updateEditButtonsUI();

      return {
        consoleContainer,
        statusIndicator,
        statusText,
        engineBadge,
        terminalOutput,
      };
    }

    const onStatusChange = (status: RunnerStatus, msg: string) => {
      const consoleUI = ensureConsole();
      consoleUI.statusText.innerText = msg;
      if (status === "loading_engine" || status === "running") {
        consoleUI.statusIndicator.className =
          "status-indicator size-2.5 rounded-full bg-amber-500 animate-pulse inline-block";
      } else if (status === "success") {
        consoleUI.statusIndicator.className =
          "status-indicator size-2.5 rounded-full bg-emerald-500 inline-block";
      } else if (status === "error") {
        consoleUI.statusIndicator.className =
          "status-indicator size-2.5 rounded-full bg-rose-500 inline-block";
      }
    };

    const appendStdout = (chunk: string) => {
      const consoleUI = ensureConsole();
      const span = document.createElement("span");
      span.className = "text-[#e3e2e6]";
      span.textContent = chunk;
      consoleUI.terminalOutput.appendChild(span);
      consoleUI.terminalOutput.parentElement?.scrollTo({
        top: consoleUI.terminalOutput.parentElement.scrollHeight,
        behavior: "smooth",
      });
    };

    const appendStderr = (chunk: string) => {
      const consoleUI = ensureConsole();
      const span = document.createElement("span");
      span.className = "text-rose-400 font-semibold";
      span.textContent = chunk;
      consoleUI.terminalOutput.appendChild(span);
      consoleUI.terminalOutput.parentElement?.scrollTo({
        top: consoleUI.terminalOutput.parentElement.scrollHeight,
        behavior: "smooth",
      });
    };

    // Execute code handler
    const handleRun = async () => {
      if (isRunning) return;
      isRunning = true;

      const consoleUI = ensureConsole();
      consoleUI.consoleContainer.classList.remove("hidden");
      runBtn.innerHTML = `${SPINNER_ICON}<span>执行中...</span>`;
      runBtn.disabled = true;
      if (asmBtn) asmBtn.disabled = true;

      if (consoleUI.engineBadge) {
        consoleUI.engineBadge.innerText =
          lang === "python"
            ? "Pyodide WASM (客户端算力)"
            : "Compiler Explorer (GCC 14.2 执行)";
      }

      consoleUI.statusIndicator.className =
        "status-indicator size-2.5 rounded-full bg-amber-500 animate-pulse inline-block";
      consoleUI.statusText.innerText = "准备运行...";

      consoleUI.terminalOutput.innerHTML = `<span class="text-muted-foreground/70">$ [${lang.toUpperCase()}] 启动执行...</span>\n`;

      const latestCode =
        isEditing && editorTextarea ? editorTextarea.value : currentCode;

      try {
        if (lang === "python") {
          await runPythonCode(latestCode, {
            onStdout: appendStdout,
            onStderr: appendStderr,
            onStatusChange,
          });
        } else {
          const targetLang: "c" | "cpp" = lang === "c" ? "c" : "cpp";
          await runCppCode(latestCode, targetLang, {
            onStdout: appendStdout,
            onStderr: appendStderr,
            onStatusChange,
          });
        }
      } catch (err: any) {
        appendStderr("\n执行出现未捕获异常: " + (err?.message || String(err)));
      } finally {
        isRunning = false;
        runBtn.innerHTML = `${PLAY_ICON}<span class="hidden sm:inline">${labelText}</span><span class="sm:hidden">运行</span>`;
        runBtn.disabled = false;
        if (asmBtn) asmBtn.disabled = false;
      }
    };

    const ensureAsmInspector = (): AsmInspectorController => {
      if (!asmInspector) {
        asmInspector = createAsmInspector(hostWrapper, {
          originalCode,
          getLatestCode: () =>
            isEditing && editorTextarea ? editorTextarea.value : currentCode,
          onSourceChange: newCode => {
            syncCode(newCode, "asm-inspector");
          },
          onResetSource: () => {
            syncCode(originalCode, "asm-inspector");
          },
        });
      }
      return asmInspector;
    };

    // Assembly inspector open/refresh helper (used by Alt+Enter shortcut)
    const openOrRefreshAsm = async () => {
      const inspector = ensureAsmInspector();
      const latestCode =
        isEditing && editorTextarea ? editorTextarea.value : currentCode;
      const targetLang: "c" | "cpp" = lang === "c" ? "c" : "cpp";

      if (asmBtn) {
        asmBtn.innerHTML = `${SPINNER_ICON}<span>加载汇编...</span>`;
        asmBtn.disabled = true;
      }

      try {
        await inspector.open(latestCode, targetLang);
      } finally {
        if (asmBtn) {
          asmBtn.innerHTML = `${ASM_ICON}<span class="hidden sm:inline">展示汇编 (RISC-V 64)</span><span class="sm:hidden">汇编</span>`;
          asmBtn.disabled = false;
        }
      }
    };

    // Assembly inspector button toggle handler
    const handleAsm = async () => {
      const inspector = ensureAsmInspector();
      if (inspector.isOpen()) {
        inspector.close();
        return;
      }
      await openOrRefreshAsm();
    };

    if (lang === "python") {
      runBtn.addEventListener(
        "mouseenter",
        () => {
          getPyodide().catch(() => {});
        },
        { once: true }
      );
    }

    editActionBtn.addEventListener("click", () => {
      setBlockEditMode(!isEditing);
    });
    runBtn.addEventListener("click", handleRun);
    asmBtn?.addEventListener("click", handleAsm);
  }
}
