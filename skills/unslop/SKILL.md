---
name: unslop
description: |
  Eliminate AI slop in code, architecture, and UI before finishing a task or when refactoring.
  Use when writing, reviewing, or cleaning up code, components, or interfaces to remove
  over-engineering, placeholder stubs, silent catch blocks, useless comments, generic
  gradient-card AI UI clichés, and bloated abstractions.
license: MIT
metadata:
  version: "1.0.0"
---

# Unslop: Ship Clean Code & Intentional UI

Strip out default LLM habits and leave only minimal, idiomatic, production-worthy code and interfaces.

## 1. Code Unslop Checklist

- **Never truncate files:** Never write `// ... existing code ...`, `// rest of implementation`, or placeholder ellipses. Every edited file must be complete and runnable.
- **No fake implementations:** Never ship `TODO: implement`, `throw new Error("not implemented")`, hardcoded dummy returns, or fake success paths unless the user explicitly asked for a scaffold.
- **Kill dead abstractions:** Do not wrap a single-use 5-line function in a class, factory, strategy pattern, or helper file. Keep logic direct and local until a second real caller exists.
- **No silent error swallowing:** Never write an empty `catch {}` / `except: pass`. Handle the error, return a meaningful state, or rethrow with context.
- **Delete narrator comments:** Remove comments that restate the next line (`// increment index`, `// return result`). Keep comments only for *why* (invariants, workarounds, non-obvious edge cases).
- **Respect existing conventions:** Match the repository's naming, formatting, error handling, and dependencies instead of inventing a parallel style or pulling in new libraries for trivial tasks.
- **Clean up after yourself:** Remove unused imports, temporary debug logs (`console.log("test")`, `print("DEBUG")`), and dead branches created during iteration.

## 2. UI / Frontend Unslop Checklist

- **Ban generic AI templates:** Avoid purple/blue neon gradients, glassmorphism blur stacked everywhere, oversized `shadow-2xl` cards, and 3-column feature grids stuffed with random emojis (`🚀✨🔥`).
- **No fake marketing metrics:** Never invent testimonials, `99.99% uptime`, `10,000+ happy users`, or fake avatars unless explicitly requested.
- **Restrained palette & typography:** Pick 1 intentional primary accent, neutral surfaces with clear contrast, and at most 2 font families. Let spacing and hierarchy carry the layout instead of borders and glow.
- **Real states matter:** Every interactive view must handle empty, loading, and error states cleanly without layout jump.
- **Responsive & accessible by default:** Verify keyboard focus, readable font sizes, contrast, and non-overflowing mobile/narrow layouts.

## 3. Execution Protocol

1. **Inspect first:** Read the surrounding files and existing patterns before writing code.
2. **Make minimal diffs:** Change only what the task requires; do not reformat unrelated files.
3. **Self-audit the diff:** Before reporting completion, scan your changes for any item in sections 1–2 and delete the slop immediately.
