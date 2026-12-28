# Stack Pack: Vue 3 / Nuxt

Loaded automatically when `vue` or `nuxt` is detected.

## VUE-01 — Reactivity Loss on Destructuring
- **DON'T:** Destructure `reactive()` objects or Pinia stores directly (`const { count } = store` or `const { user } = state`).
- **WHY:** Silently breaks reactivity — UI stops updating when state changes.
- **DO:** Access properties on the reactive object or use `toRefs()` / `storeToRefs()` for Pinia stores.
- **SKIP WHEN:** Destructuring plain non-reactive constants or deliberately reading a one-time snapshot.

## VUE-02 — Mutating Props Directly
- **DON'T:** Assign to `props.value` or bind `v-model="props.name"` inside child components.
- **WHY:** Violates one-way data flow and causes unpredictable parent/child state drift + runtime warnings.
- **DO:** Emit events (`defineEmits`) or use `defineModel()` (Vue 3.4+) for two-way bindings.
- **SKIP WHEN:** Never skip direct primitive prop mutation; if working on a local draft, clone into a local `ref`.

## VUE-03 — Side Effects in `computed` & Uncleaned `watch` / Listeners
- **DON'T:** Perform async fetches or mutate state inside `computed()`, or register timers/window listeners in `onMounted` without `onUnmounted` cleanup.
- **WHY:** `computed` must be pure; uncleaned listeners leak memory and trigger duplicate handlers across route changes.
- **DO:** Keep `computed` pure; use `watch`/`watchEffect` with `onCleanup` (or `AbortController`) for async work and clean up listeners in `onUnmounted`.
- **SKIP WHEN:** Composables using VueUse helpers that auto-clean on scope dispose.

## VUE-04 — Missing `v-for` Keys & `v-if` + `v-for` on Same Element
- **DON'T:** Omit `:key`, use unstable array index keys on mutable lists, or combine `v-if` and `v-for` on the same element.
- **WHY:** Triggers Vue priority bugs, wasted renders, and corrupted item DOM state.
- **DO:** Filter via a `computed` list (or wrap in `<template v-for>`) and bind unique stable `:key="item.id"`.
- **SKIP WHEN:** Static, immutable lists with no reordering or child component state.

## VUE-05 — Unsafe `v-html` Usage
- **DON'T:** Bind API/user data directly to `v-html`.
- **WHY:** Direct XSS vulnerability.
- **DO:** Use mustache interpolation `{{ text }}` or sanitize HTML with DOMPurify first.
- **SKIP WHEN:** Hardcoded static strings from trusted local constants.
