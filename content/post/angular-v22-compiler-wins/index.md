---
title: "The quiet compiler wins in Angular v22 (and why they matter more with agents)"
date: 2026-12-16T13:51:49.275Z
thumbnail: ""
draft: true
---

In my [AI setup post](/post/angular-ai-setup/) I said one of my hard rules is that the build has to pass before an agent's task counts as done. That rule only works as well as the compiler does. Every mistake `ng build` catches is one I don't have to find myself in review or in the browser.

That's why I've been paying attention to the less flashy parts of the Angular v22 releases. Not the stuff that got keynote slides, but the new compiler checks, diagnostics, and defaults. A lot of them catch exactly the kinds of mistakes agents (and, fine, people) make all the time.

Here's what I've turned on, and why.

> Everything here is from Angular 22.0 through 22.3. I'll note the version where it matters.

## `strictTemplates` is on by default now

This is the big one, and it's easy to miss because `ng update` hides it from you.

Starting in v22, `strictTemplates` defaults to `true`. New projects get full template type checking without any config. **But** if you update an existing project, the migration adds `"strictTemplates": false` to your `tsconfig.json` to keep your build from suddenly breaking.

```json
{
  "angularCompilerOptions": {
    "strictTemplates": false
  }
}
```

That's a reasonable choice for a migration, but it means a lot of updated apps are still running in the old loose mode without knowing it. If you saw that line show up in your v22 update diff, plan to take it back out.

**What it catches:** basically everything else in this post. Most of the checks below only run with `strictTemplates` on. Without it, an agent can bind a `string` to a `number` input, misspell a property on an object, or pass the wrong type to an event handler, and the build passes anyway.

If removing it gives you a wall of errors, this is a great job to hand to an agent. Have it fix one component at a time, with `ng build` as the check after each one.

## Catching misspelled outputs: `strictUnclaimedEventNames`

New in 22.2, and opt-in (it stays `false` even with `strictTemplates` on):

```json
{
  "angularCompilerOptions": {
    "strictUnclaimedEventNames": true
  }
}
```

Here's the problem it solves. Say `ProductCard` has an output called `addToCart`:

```html
<!-- Before: compiles fine, does nothing -->
<app-product-card [product]="p" (addedToCart)="onAdd($event)" />
```

There's no `addedToCart` output, but Angular has always let this through. As far as the compiler knew, it could be a native DOM event or a custom event bubbling up from a child. So the handler just never runs, and nothing tells you why.

With `strictUnclaimedEventNames`, that's now a compile error. It reports event bindings on elements with a matching directive when the name is neither an output of that directive nor a known DOM event.

**What it catches:** agents *love* to guess output names. `addedToCart` vs `addToCart`, `selectionChange` vs `selectedChange`, `onSave` vs `save`. Each one is a bug that builds fine and only shows up when someone clicks the button.

The check is deliberately conservative. It only looks at single-word camelCase names, so dash-separated custom events like `(my-event)` are exempt. If your app actually listens for camelCase custom events bubbling up from children, don't turn this on.

## Numeric CSS values without a unit (NG8119)

New extended diagnostic in 22.3, `numericCssPropertyRequiresUnit`:

```html
<!-- Before: browser ignores it, element has no width -->
<div [style.width]="500"></div>

<!-- After -->
<div [style.width.px]="500"></div>
```

Binding a bare number to `width`, `padding`, `margin`, `font-size` and friends sets the property to `"500"`, which the browser silently throws away. No error, no warning, the style just isn't there.

**What it catches:** this is a classic "looks right in the diff" bug. An agent computes a width, binds it, and the code reads perfectly fine. You only notice when the layout is wrong.

Like all extended diagnostics, it needs `strictTemplates` and shows up as a **warning** by default. Warnings don't fail the build, and an agent will happily ignore them. So I promote extended diagnostics to errors:

```json
{
  "angularCompilerOptions": {
    "extendedDiagnostics": {
      "defaultCategory": "error"
    }
  }
}
```

That way, any new diagnostic Angular adds in a future version also fails the build by default, and you can turn down individual ones that are too noisy.

## Unknown bindings on `<ng-template>`: `strictNgTemplateTypes`

Also new in 22.3, behind its own flag:

```json
{
  "angularCompilerOptions": {
    "strictNgTemplateTypes": true
  }
}
```

Property bindings on an `<ng-template>` that no directive claims used to be silently ignored, unlike on normal elements, where they're an error.

```html
<!-- Before: silently ignored. After: compile error -->
<ng-template [ngTemplateOutletContex]="ctx">...</ng-template>
```

<!-- TODO: swap in a better real-world example; confirm the exact error text -->

**What it catches:** misspelled inputs on structural directives, or inputs an agent made up for a directive that isn't even imported. The commit calls this a temporary flag that will be removed in the next breaking-change window, so you might as well turn it on now.

## `?.` now narrows, and returns `undefined`

Two related v22 changes make template optional chaining behave like TypeScript:

1. **Narrowing works.** Type checking of `a?.b` now narrows nullables correctly, the same way TypeScript does.
2. **`?.` returns `undefined`, not `null`.** Angular's old `?.` returned `null` when the left side was nullish. Now it matches JavaScript.

The first change means the `optionalChainNotNullable` and `nullishCoalescingNotNullable` diagnostics now fire in places they didn't before. These are the checks that tell you "this `?.` or `??` is pointless, the value can't be null."

```html
<!-- user: User (not nullable) -->

<!-- Now flagged: the ?. is unnecessary -->
{{ user?.name }}

<!-- Now flagged: the ?? fallback can never be used -->
{{ user.name ?? 'Anonymous' }}
```

**What it catches:** defensive `?.` and `??` scattered everywhere is one of the most recognizable patterns in AI-written templates. It's not *wrong*, but it hides what the types actually say, and a `?? 'Anonymous'` fallback that can never be reached is misleading to the next reader.

Again, `ng update` plays it safe here. It disables those two diagnostics in your tsconfig, and wraps existing expressions in `$safeNavigationMigration(...)` to keep the old `null` behavior.

```html
{{ $safeNavigationMigration(foo?.bar) }}
```

That's a migration aid, not an API. It's not a real function, and Angular says it may be removed later. Searching your templates for `$safeNavigationMigration` gives you a clean to-do list for an agent: remove the wrapper, check whether anything relied on `null` vs `undefined`, run the tests.

## Exhaustive `@switch`, now for discriminated unions

`@switch` can already check at compile time that you've handled every case, using `@default never;`. In v22 you can also give `never` an expression, which is what makes this work with discriminated unions:

```ts
@Component({
  template: `
    @switch (state.status) {
      @case ('loading') { <app-spinner /> }
      @case ('error') { <p>{{ state.message }}</p> }
      @case ('success') { <app-results [items]="state.items" /> }
      @default never(state);
    }
  `,
})
export class Results {
  state!:
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'success'; items: Item[] };
}
```

Add `{ status: 'empty' }` to that union and the template stops compiling until you handle it.

**What it catches:** this one is more about *change* than about writing new code. Ask an agent to "add an empty state to the results API" and it'll update the type and the service, and maybe forget the template. With `never(state)`, the build reminds it.

One gotcha from the docs: exhaustiveness relies on TypeScript narrowing, which doesn't work through a function call. So `@switch (state())` on a signal won't narrow. Assign it first with `@let s = state();` and switch on `s`.

## OnPush by default

Components without a `changeDetection` setting are now `OnPush` in v22. The `ng update` migration adds `ChangeDetectionStrategy.Eager` (the new name for the old default) to existing components so nothing changes behavior.

```ts
// Added by ng update to existing components
@Component({
  selector: 'app-legacy',
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `...`,
})
```

There's nothing to set up for new code. But I'd treat every `Eager` the migration added as tech debt. Each one marks a component that might be mutating state in a way OnPush won't pick up.

**Agent angle:** a lot of what agents learned about Angular is from the time when everything was checked eagerly, so they'll happily mutate an array in place and expect the view to update. With OnPush as the default and signals for state, that code now visibly fails to update, instead of happening to work.

<!-- TODO: does a component with Eager + signals-only state have any perf cost worth calling out? Maybe a short "how to safely remove Eager" checklist. -->

## `@Service()`

v22 adds `@Service()`, a shorter version of `@Injectable({ providedIn: 'root' })`:

```ts
// Before
@Injectable({ providedIn: 'root' })
export class CartService {
  private http = inject(HttpClient);
}

// After
@Service()
export class CartService {
  private http = inject(HttpClient);
}
```

It's also stricter. `@Service()` supports `inject()` but **not** constructor injection, and it doesn't support `useClass`-style provider keys or non-root scopes. For those, you still use `@Injectable`. There's a migration to convert existing services where it can:

```shell
ng generate @angular/core:service
```

<!-- TODO: confirm what error you get when using constructor params with @Service -->

**Agent angle:** constructor injection is all over the Angular code on the internet, so agents keep writing it. `@Service()` blocks that pattern for most services, and it's one fewer convention you need to spell out in your `CLAUDE.md`.

## A few smaller things

These don't really need their own section, but I've noticed every one of them:

- **Templates can read `private` members (22.2).** `private` fields on the component itself can now be used in its template. This matters most with `isolatedDeclarations`, where every non-private property needs an explicit type. Template-only state can now just be `private`. It only applies to members on the component itself (`private prop.a` on another class still errors), and it's TypeScript's `private`, not `#private` fields.
- **`++` and `--` in templates (22.3).** `(click)="count++"` now works, matching JavaScript. Like other assignments, these only work in event handlers, not in bindings or interpolations.
- **Inlay hints and document symbols for templates (22.0).** The language service can now show inferred types inline in templates, and lists `@if`/`@for` blocks, components, and template variables in the editor's outline and breadcrumbs. That helps a lot when reviewing a big template an agent wrote.

<!-- TODO: name the VS Code settings for template inlay hints, add a screenshot -->

## My v22 `tsconfig.json`

Here's everything above in one place:

```json
{
  "compilerOptions": {
    "strict": true
  },
  "angularCompilerOptions": {
    "strictTemplates": true,
    "strictInjectionParameters": true,
    "strictInputAccessModifiers": true,
    "strictUnclaimedEventNames": true,
    "strictNgTemplateTypes": true,
    "extendedDiagnostics": {
      "defaultCategory": "error"
    }
  }
}
```

(`strictTemplates: true` is the default now, but I leave it in explicitly so it's obvious to anyone reading the file. That includes agents.)

## Wrapping up

None of this is exciting. There's no new rendering model and no new reactive primitive. But I think this kind of change does the most for day-to-day work with agents. Each check turns a class of "builds fine, broken at runtime" bugs into "doesn't build", and "doesn't build" is a problem an agent can fix on its own without me.

If you take one thing from this post: open your `tsconfig.json`, look for anything `ng update` turned *off*, and start turning it back on.
