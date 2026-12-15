---
title: My AI setup for Angular development
date: '2026-12-15T13:51:49.275Z'
thumbnail: ''
draft: false
atUri: at://did:plc:7kwylbxx56yro6aqz3oh5d2s/site.standard.document/3n4qbm3tmze2e
---

There's no shortage of "how I use AI to code" posts right now, but most of the ones I've read have React or Next.js in mind. If you've ever asked an agent to "add a component" to a modern Angular app and gotten back an `NgModule`, `*ngIf`, and a constructor full of injected services, you know the defaults aren't great for us.

So I wanted to write down what my setup actually looks like: the workflow I follow, the project context I give the agent, and the small set of agent presets I reuse across Angular projects. It mostly comes down to making the agent's defaults match the Angular I actually want to write.

## The problem: Angular has moved fast

Angular has changed more in the last few years than in the five before that. Standalone components are the default. We've got signals and built-in control flow like `@if` and `@for`. New CLI apps are zoneless by default and use Vitest instead of Karma.

That's great for us, but it means a huge chunk of the Angular code on the internet (and in a model's training data) is outdated. Left on its own, an agent will happily mix eras in a single file. So the first thing I do is tell it which Angular conventions I'm using.

## Step 1: Project context

Most of the agents I use support a project instructions file like `CLAUDE.md`, `AGENTS.md`, or `GEMINI.md`. This is the most important file in the whole setup, and it's also the one people tend to overload. The good news is that the Angular CLI can generate a starting point for you. When you create a new project, `ng new` can ask which AI tools you use. You can also pass in the tool directly.

```shell
ng new my-app --ai-config=claude-code
```

I treat the generated `CLAUDE.md` as a base and then add the things that are specific to my project. Here's roughly what mine looks like:

```md
# Project

Angular app using standalone components, signals, and zoneless change detection.

## Commands
- `npm start` – dev server
- `npx ng build` – production build, must pass before a task is done
- `npx ng test --watch=false` – unit tests (Vitest)
- `npx ng lint` – lint (if you've configured a lint target)

## Angular conventions
- Standalone components only. Never create NgModules.
- Leave out `standalone: true`. It's the default.
- Use `input()`, `output()`, and `model()`, not decorators.
- Use `inject()`, not constructor injection.
- Use `@if`, `@for`, `@switch`. Never `*ngIf` / `*ngFor`.
- `@for` always has a `track` expression.
- Use `OnPush`. It's the default in Angular 22+, so leave it implicit.
- Use signals for state and `computed()` for derived state. If the derived
  value also needs to be writable, use `linkedSignal()`.
- Use `class` and `style` bindings, not `ngClass` / `ngStyle`.
- Use `NgOptimizedImage` for static images.

## Project structure
- Feature folders under `src/app/features/<name>/`
- Shared UI in `src/app/ui/`
- Data access lives in services under `src/app/data/`, never in components.
```

A few things I've learned about this file:

- Keep it short: If a rule only matters for one kind of task, it belongs in an agent preset (more below), not here.
- Write negative rules: "Use signals" is less effective than "Use signals. Do not use `BehaviorSubject` for component state." I've found it helps to spell out what I want to avoid.
- List the commands: The agent should never have to guess how to build or test the project. This matters a lot for the workflow below.

## Step 2: Give it the Angular MCP server

The Angular CLI ships with an [MCP server](https://angular.dev/ai/mcp), which gives the agent tools to look things up instead of guessing from memory. If you ran the `ng new` command above with Angular CLI 22.3.1, you've already got a `.mcp.json` file. For an existing project, you can add the server to Claude Code with a single command.

```shell
claude mcp add angular-cli -- npx -y @angular/cli mcp
```

Or, if you want to check it into the repo for your whole team, here's what goes in `.mcp.json`.

```json
{
  "mcpServers": {
    "angular-cli": {
      "command": "npx",
      "args": ["-y", "@angular/cli", "mcp"]
    }
  }
}
```

The tools I find most useful are:

- `list_projects` reads `angular.json` to get the workspace layout and reports the Angular version when available.
- `get_best_practices` returns Angular's best-practices guide. I have my agents pass in the workspace path before writing Angular code.
- `search_documentation` searches angular.dev. Pass the major version from `list_projects` as `version` to search the docs for your version of Angular.

I get the most use out of the documentation search. When the agent isn't sure about an API, I'd rather it look it up than confidently make something up.

## Step 3: The workflow

For any non-trivial change, I follow the same steps.

1. Plan: I describe the feature and ask the agent to come up with a plan *without writing code*. I read it and push back. This is where I catch things like "you're about to put HTTP calls in a component" before they happen.
2. Implement in small steps: One component, one service, one route at a time. I don't want to have to review twenty files at once.
3. Verify: After every step, the agent runs `ng build` and the relevant tests. Angular's template type checking catches a ton of incorrect bindings and inputs the agent made up.
4. Review: Before I commit, I have a separate agent review the diff (more on that below).
5. Commit: Small commits, so I can easily throw away a step that went sideways.

I want the agent to be able to check its own work. If the only way to know whether something works is for me to open the browser, I become the bottleneck. So I lean hard on the things Angular gives us out of the box: strict template checking (`strictTemplates`), typed forms, and a fast Vitest setup.

Make sure your `tsconfig.json` has the strict flags on. Older projects may have these turned off. In newer projects, some are on by default even if they're missing from the file.

```json
{
  "compilerOptions": {
    "strict": true
  },
  "angularCompilerOptions": {
    "strictTemplates": true,
    "strictInjectionParameters": true,
    "strictInputAccessModifiers": true
  }
}
```

### Automate the boring checks with hooks

I use a [hook](https://code.claude.com/docs/en/hooks#posttooluse) to format and lint files after Claude uses `Edit` or `Write`. Here's the setup for TypeScript files in `.claude/settings.json`.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/hooks/format.sh\""
          }
        ]
      }
    ]
  }
}
```

Then in `.claude/hooks/format.sh`, grab the file path from the JSON Claude sends to stdin.

```bash
file=$(jq -er '.tool_input.file_path') || exit 2
[[ "$file" == *.ts ]] || exit 0

cd "$CLAUDE_PROJECT_DIR" || exit 2
./node_modules/.bin/prettier --write "$file" >&2 || exit 2
./node_modules/.bin/eslint --fix "$file" >&2 || exit 2
```

This assumes you have Bash and `jq` available and Prettier and ESLint set up in the project. If lint fails, `exit 2` tells Claude Code to show the agent the error from stderr. Files created by running `ng generate` in a shell won't trigger this hook.

## Step 4: Agent presets

I keep a handful of presets for Angular work. In Claude Code these are subagents in `.claude/agents/`, and each one is a Markdown file with a short description, a limited set of tools, and a focused prompt.

I keep four of them.

### `ng-component`: building UI

```md
---
name: ng-component
description: Creates or modifies Angular components, directives, and pipes. Use for any UI work in src/app.
tools: Read, Edit, Write, Bash, mcp__angular-cli__list_projects, mcp__angular-cli__get_best_practices, mcp__angular-cli__search_documentation
---

You build Angular components for this project.

Before writing code, call `list_projects` and pass the workspace path to
`get_best_practices` once per session.

Rules:
- Generate new components with `npx ng generate component <path>`, then edit them.
  Do not hand-write the boilerplate.
- Use `input()` or `input.required()` for inputs, `output()` for events
  and `model()` for two-way bindings.
- OnPush, built-in control flow, `inject()`.
- Inline templates for components under ~30 lines of markup, separate
  files otherwise.
- Components are presentational by default. If data loading is needed, ask
  for or use an existing service. Do not call `HttpClient` from a component.
- Use host bindings in the `host` object, not `@HostBinding`/`@HostListener`.
- Accessibility: every interactive element is keyboard reachable and has an
  accessible name. Prefer native elements over `div` with click handlers.

When done, run `npx ng build` and fix any errors before reporting back.
```

Using `ng generate` matters more than it looks. It means the file naming, selector prefix, and folder layout always match the project's schematics config, instead of whatever the model decides that day.

### `ng-data`: services and state

```md
---
name: ng-data
description: Creates services, HTTP data access, and signal-based state. Use for API integration and shared state.
tools: Read, Edit, Write, Bash, mcp__angular-cli__list_projects, mcp__angular-cli__search_documentation
---

You write data access and state for this project.

Rules:
- Services use `providedIn: 'root'` unless told otherwise.
- Expose state as readonly signals. Keep writable signals private.
- Use `httpResource()` / `resource()` for reads tied to reactive params.
  Use `HttpClient` directly for mutations.
- Convert at the boundary: if an API is Observable-based, use `toSignal()`
  where it's consumed, not deep inside the service.
- Type every response. No `any`.
- Look up `resource`/`httpResource` before using them. Pass the major version
  from `list_projects` to `search_documentation`.
```

### `ng-test`: writing tests

```md
---
name: ng-test
description: Writes and fixes unit tests. Use after implementing a feature, or when tests fail.
tools: Read, Edit, Write, Bash
---

You write Vitest unit tests for Angular code.

Rules:
- Test behavior through the DOM, not private fields. Query by role or text.
- Set inputs with `fixture.componentRef.setInput()`.
- Call `await fixture.whenStable()` instead of manual `detectChanges()` loops.
  The app is zoneless.
- Mock HTTP with `provideHttpClientTesting()`, never by stubbing services
  unless the test is explicitly about the consumer.
- Run only the relevant spec file while iterating, then the full suite once
  at the end: `npx ng test --watch=false`.
- Never weaken or delete an assertion to make a test pass. If you believe the
  test is wrong, say so and stop.
```

That last rule is the most important line in the file. Without it, a test agent can "fix" a failing test by deleting the part that fails.

### `ng-reviewer`: a second pair of eyes

```md
---
name: ng-reviewer
description: Reviews the current diff for Angular-specific problems. Use before committing.
tools: Read, Grep, Glob
---

Review the supplied diff for this Angular project. Do not edit files.

Look for:
- Code that goes against our conventions, like NgModules, `*ngIf`/`*ngFor`,
  `@Input`/`@Output`, constructor injection or `standalone: true`.
- Tracking by `$index` in an `@for` loop when items can change order.
- `effect()` used to copy one signal into another.
- Subscriptions that can outlive the component.
- Business logic or HTTP calls inside components.
- Accessibility regressions.
- Anything that contradicts `CLAUDE.md` or `AGENTS.md`.

Report findings as a list with file:line and a one-line fix. If there's
nothing worth flagging, say so. Don't invent issues.
```

The reviewer has no write tools on purpose. I pass it the output of `git diff` for unstaged changes or `git diff --cached` for staged changes. If I've added new files, I make sure to stage them first. A fresh review can catch things the implementing agent talked itself into.

### Checks and balances: mixing agents with Air

A fresh context window helps, but there's still a blind spot. If the same model writes the code and reviews it, it tends to like its own ideas. It has the same habits, makes the same assumptions, and misses the same edge cases. What I really want is a reviewer that *thinks differently* from the implementer.

[JetBrains Air](https://www.jetbrains.com/help/air/) has been my day-to-day tool for working with agents. I'm a bit biased since I work for JetBrains, but I like that I still have full access to my code.

For this I use [presets](https://www.jetbrains.com/help/air/air-in-ides-presets.html). A preset saves the settings I want to start a session with. The available options depend on the agent.

- **Agent**: which installed agent to run
- **Model** and **Effort**
- **Mode** and whether to start in **Plan mode**
- **Injected instructions**: text sent before your first prompt, without cluttering the conversation

I can pick a different agent for each preset. Here's how I have mine set up.

| Preset          | Agent / model                 | Effort  | Plan mode | Injected instructions                       |
| --------------- | ----------------------------- | ------- | --------- | ------------------------------------------- |
| `ng:plan`      | Claude Agent, strongest model | High    | On        | "Propose a plan only, no code"              |
| `ng:build`     | Claude Agent                  | Medium  | Off       | `ng-component` / `ng-data` rules            |
| `ng:tests`     | Claude Agent, lighter model   | Low     | Off       | `ng-test` rules                             |
| `ng:review`    | OpenAI Codex                  | High    | Off       | `ng-reviewer` checklist                     |
| `ng:tiebreak`  | Junie or Gemini CLI           | Medium  | Off       | "Given this diff and review, who's right?"  |

I reuse the prompts from the Claude Code subagents above. For example, the `ng-reviewer` checklist goes in the review preset's injected instructions. That lets me have Codex review Claude's changes. The tool permissions in the Claude Code file don't carry over to Codex.

In practice the loop looks like this:

1. Start an `ng:build` session and implement the step.
2. Start an `ng:review` session on the same working tree and ask it to review the diff.
3. Hand the findings back to the build session. If it disagrees with a finding, I ask it to explain why.
4. If the two really disagree (say, whether `linkedSignal()` or `computed()` fits better), I start an `ng:tiebreak` session or just make the call myself.

What surprised me is how *differently* the models fail. One will catch a poorly chosen `track` expression and a subscription leak but miss an over-engineered service. Another flags the architecture but doesn't notice an `@Input()` that slipped back in. Pairing them catches far more than running either one twice.

A few tips:

- **Name presets by task, not by model.** `ng:review` stays the same when I swap the model behind it next month, and so does my muscle memory.
- **Use effort to spend wisely.** Planning and review get the expensive settings. Test scaffolding and small fixes get the cheap ones.
- **Keep the shared rules in `AGENTS.md`.** When both files are present, I add `@AGENTS.md` on its own line in `CLAUDE.md` so [Claude Code loads the shared rules](https://code.claude.com/docs/en/memory#agents-md). The presets just add the role-specific instructions. That way a Codex reviewer and a Claude implementer judge the code by the same standard.

## Putting it together

Here's what a typical feature looks like end to end:

```txt
me:     I want a settings page with a profile form and a theme toggle. Plan it first.
agent:  (plan: route, 2 components, a SettingsService, tests)
me:     Use signal forms, and the theme should live in the existing ThemeService.
agent:  (updated plan)
me:     Go. One step at a time.
        → ng-data updates ThemeService, builds
        → ng-component creates settings page + form, builds
        → ng-test writes specs, runs them
me:     Review it.
        → ng-reviewer flags `track $index` on a sortable list and a subscription leak
agent:  fixes, rebuilds, tests pass
me:     (reads diff, commits)
```

I'm still involved at every decision point, but I don't have to remember to run the build, type out boilerplate, or catch `*ngIf` sneaking back in.

## Wrapping up

- A **short project file** that pins the agent to modern Angular.
- The **Angular MCP server**, so the agent looks things up instead of guessing.
- A **workflow** where the agent plans first, works in small steps, and verifies its own work with the compiler and tests.
- A few **focused presets** for components, data, tests, and review.
