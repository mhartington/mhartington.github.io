---
title: "Angular ships debugging tools for your AI agent"
date: 2026-12-16T13:51:49.275Z
thumbnail: ""
draft: true
---

In the last two posts, we gave AI agents tools for *using* an Angular app. First we registered our own tools with [WebMCP](/post/angular-webmcp/), then we let [Signal Forms register themselves](/post/signal-forms-webmcp/). Both of those were about the people using the app.

This one is about us, the people building it.

When I ask an agent to debug something like "why is the cart total wrong?", it usually starts by reading source code and forming a theory. Sometimes the theory is right. But a lot of Angular bugs only show up at runtime: a service that got provided twice, a `computed` that isn't tracking what you think it's tracking. You can't see those by reading files. You have to look at the running app.

It turns out Angular now lets an agent do exactly that. Since v22, in dev mode, every Angular app exposes two built-in tools that hand an agent the app's live **dependency injection graph** and **signal graph**. I haven't seen anyone write about them, so let's take a look.

> **Heads up:** Everything here is experimental, on both the Angular and the Chrome side. Written against Angular 22.3.

## How the tools are exposed

These tools aren't registered with WebMCP like the ones in the previous posts. Instead, they use a Chrome DevTools mechanism. DevTools fires a `devtoolstooldiscovery` event on the page, and anything on the page can respond with a group of tools. Angular's response looks roughly like this:

```ts
window.addEventListener('devtoolstooldiscovery', (event) => {
  event.respondWith({
    name: 'Angular',
    tools: [diGraphTool, signalGraphTool],
  });
});
```

A few things are worth knowing:

- **It's dev mode only.** Angular registers the listener when the platform is created, behind an `ngDevMode` check. Production builds don't include these tools at all, so you're not shipping your DI graph to users.
- **There's nothing to install or configure.** If you're running `ng serve`, the tools are already there.
- **They're meant for developers, not end users.** That's why they don't go through WebMCP, which is the channel for tools a user's agent might call.

## Connecting an agent

The agent side is the [Chrome DevTools MCP server](https://github.com/ChromeDevTools/chrome-devtools-mcp). It drives a Chrome instance and, with an experimental flag turned on, picks up these "third-party developer tools" from the page.

For Claude Code:

```shell
claude mcp add chrome-devtools -- npx -y chrome-devtools-mcp@latest --categoryExperimentalThirdParty=true
```

Or in `.mcp.json`, next to the Angular CLI server from my [AI setup post](/post/angular-ai-setup/):

```json
{
  "mcpServers": {
    "angular-cli": {
      "command": "npx",
      "args": ["-y", "@angular/cli", "mcp"]
    },
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@latest", "--categoryExperimentalThirdParty=true"]
    }
  }
}
```

That flag adds two MCP tools:

- `list_3p_developer_tools` lists the tools the page exposes. On an Angular dev server, that includes `angular:di_graph` and `angular:signal_graph`.
- `execute_3p_developer_tool` runs one of them by name, with JSON-stringified params.

There's also an escape hatch. The agent can call `window.__dtmcp.executeTool(toolName, params)` from the server's `evaluate_script` tool. That's handy when it wants to post-process the result in the page instead of pulling a huge JSON blob into its context.

<!-- TODO: confirm minimum Chrome version for devtoolstooldiscovery (the docs list Chrome 150+ for WebMCP; unclear if the discovery event has its own requirement) -->

So the setup is: the Angular CLI MCP server for docs and project info, the Chrome DevTools MCP server for the running app, and Angular's in-page tools for framework internals.

## `angular:di_graph`: who provided what, where

This tool takes no input and returns the entire dependency injection graph for the app:

- **`elementInjectorRoots`** is the element injector tree, one root per Angular app on the page. Each node has a `name`, its `providers` (`token` plus the resolved `value` if it has been created), any `viewProviders`, the `hostElement` it belongs to, and its `children`.
- **`environmentInjectorRoot`** is the environment injector tree: the root injector, route injectors, lazy-loaded boundaries, and so on. Each node has the same `name`/`providers`/`children` shape.

### The bug: two carts

Here's a bug I've written more than once. `CartService` is a root service, but at some point someone (me) added it to a component's `providers` to "make the dependency explicit."

```ts
@Component({
  selector: 'app-mini-cart',
  providers: [CartService], // 🙃
  template: `...`,
})
export class MiniCart {
  readonly cart = inject(CartService);
}
```

Now the mini cart in the header has its own `CartService` instance. You add an item on the product page, and the header still says zero.

An agent reading the source *might* catch it if it happens to open the right file. With `angular:di_graph` it doesn't have to guess. It can see `CartService` provided in the root environment injector *and* in the element injector attached to `<app-mini-cart>`, with two different resolved values.

<!-- TODO: replace with real (trimmed) output from the demo app -->

```json
{
  "elementInjectorRoots": [
    {
      "name": "App",
      "type": "element",
      "providers": [],
      "children": [
        {
          "name": "MiniCart",
          "type": "element",
          "providers": [{ "token": "CartService", "value": { "items": [] } }],
          "children": []
        }
      ]
    }
  ],
  "environmentInjectorRoot": {
    "name": "R3Injector",
    "type": "environment",
    "providers": [{ "token": "CartService", "value": { "items": ["..."] } }],
    "children": []
  }
}
```

The prompt doesn't need to be clever. "The mini cart doesn't update when I add items. Use the Angular DI graph to check how `CartService` is provided." That's enough.

### Known limits

The commit that added this tool is upfront about a few gaps:

- Every element injector falls back to an environment injector, but **that edge isn't in the graph yet**. The agent can see that a component's environment injector is *somewhere* in the tree, but not which one.
- **Multiple Angular apps on one page** (micro frontends) aren't supported yet.
- It walks the whole tree on every call. That's fine for a debugging tool, but don't expect it to be instant on a huge app.

## `angular:signal_graph`: why didn't that update?

The second tool takes one input, `target`, which must be a component's **host element**. It returns the reactive graph behind that component:

- **`nodes`**: every signal, `computed`, and `effect` the component's effects depend on (including the template itself, as `kind: 'template'`). Each node has its current `value`, a `label` (the variable name, so `const total = computed(...)` shows up as `total`), and an `epoch` that increases each time the value changes.
- **`edges`**: `{ consumer, producer }` pairs, as indexes into `nodes`. `{ consumer: 2, producer: 0 }` means node 2 reads node 0.

The graph follows dependencies into signals that live in other services, so if your component reads `CartService.total`, that shows up. It does *not* include signals that are only used by child components, so point it at the component you actually care about.

How does an agent pass a DOM element over MCP? The Chrome DevTools MCP server handles that. Any parameter marked as an `HTMLElement` is swapped for a `uid`, which the agent gets from the server's page snapshot. So the flow is: take a snapshot, find the `uid` for `<app-cart-summary>`, then call `angular:signal_graph` with it.

### The bug: a total that won't update

```ts
@Component({
  selector: 'app-cart-summary',
  template: `Total: {{ total() | currency }}`,
})
export class CartSummary {
  private readonly cart = inject(CartService);
  private readonly discount = 0.1; // later changed by a promo code... somehow

  readonly total = computed(() => this.cart.subtotal() * (1 - this.discount));
}
```

When a promo code is applied, the total doesn't change. In the signal graph, the agent can see that `total` has exactly one producer, `subtotal`. There's no node for the discount at all, because it's a plain class field and not a signal. That tells it the bug is "this isn't reactive," not "the promo code logic is broken." It's the right fix with a lot less wandering around.

The `epoch` values help too. If a `computed`'s epoch hasn't moved after the user did something, it never re-ran. If it moved but the template's epoch didn't, the problem is somewhere else.

<!-- TODO: real screenshot/transcript of the agent calling take_snapshot → angular:signal_graph and explaining the missing edge -->

## Adding your own debugging tools

You can expose your own developer-only tools through the same channel. Back in part one I mentioned the `debugging` annotation on WebMCP tools (added in 22.3). Here's what it's for.

When a WebMCP tool has `annotations: { debugging: true }`, the Chrome DevTools MCP server treats it as a developer tool. It leaves it out of the regular WebMCP tool list and puts it in the same third-party category as `angular:di_graph`. So you write it with the same `declareExperimentalWebMcpTool` API from part one, and it shows up where developers look instead of where a user's agent looks.

```ts
// cart-debug.ts
import { Service, declareExperimentalWebMcpTool, inject, isDevMode } from '@angular/core';
import { CartService } from './cart.service';
import { PricingRules } from './pricing-rules';

@Service()
export class CartDebugTools {
  constructor() {
    if (!isDevMode()) return;

    declareExperimentalWebMcpTool({
      name: 'debugCartPricing',
      description:
        'Returns how the cart total was calculated: each line item, the pricing rules that applied, and any discounts.',
      annotations: { readOnlyHint: true, debugging: true },
      execute: () => {
        const cart = inject(CartService);
        const rules = inject(PricingRules);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                items: cart.items(),
                appliedRules: rules.appliedTo(cart.items()),
                subtotal: cart.subtotal(),
                total: cart.total(),
              }),
            },
          ],
        };
      },
    });
  }
}
```

A couple of notes:

- `debugging: true` is a hint for the agent tooling. **It doesn't stop the tool from shipping.** If you don't want it in production, guard it yourself. I'm using `isDevMode()` here.
- Since these are WebMCP tools, they need a browser with WebMCP turned on. The Chrome DevTools MCP docs list Chrome 150+ with `--enable-features=WebMCP`. Angular's built-in `angular:*` tools don't have this requirement, because they use the discovery event instead.

<!-- TODO: verify end-to-end that a debugging:true WebMCP tool shows up in list_3p_developer_tools with --categoryExperimentalThirdParty=true (and whether --categoryExperimentalWebmcp is also needed) -->

I like this for domain-specific state that's painful to inspect by hand: pricing rules, feature flags, permission checks, a state machine's current state. Anything you'd normally `console.log` while debugging is a good candidate.

## Telling the agent to use them

Agents won't reach for these tools unless they know they exist, so I added a few lines to my project's `CLAUDE.md`:

```md
## Runtime debugging
- The dev server exposes Angular debugging tools through the chrome-devtools MCP server.
  Use `list_3p_developer_tools` to see them.
- For "wrong instance" or "service not shared" bugs, check `angular:di_graph` before reading code.
- For "UI didn't update" bugs, take a snapshot and run `angular:signal_graph` on the
  component's host element. Look for missing edges and epochs that didn't change.
```

## Wrapping up

Across these three posts, the theme is that Angular is starting to treat AI agents as a real audience. WebMCP tools and Signal Forms give a user's agent a proper API instead of pixel-clicking. The in-page debugging tools give *your* agent a look at what the framework is actually doing at runtime, instead of a guess based on source files.

The debugging tools are the easiest of the three to try, since they're already running on your dev server. Add the Chrome DevTools MCP server with the third-party flag, point it at `localhost:4200`, and ask your agent to explain your DI graph. You might be surprised by what's provided where.
