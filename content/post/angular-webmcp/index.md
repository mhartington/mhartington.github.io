---
title: Turning your Angular app into an AI tool with WebMCP
date: '2026-12-17T13:51:49.275Z'
thumbnail: ''
draft: false
atUri: at://did:plc:7kwylbxx56yro6aqz3oh5d2s/site.standard.document/3n4vdhdku3a2o
---

Right now, when a browser agent wants to do something on a website, it mostly does what we do: it looks at the page, finds a button, clicks it, waits, takes another screenshot, and hopes the layout didn't shift. It works, kind of. But it's slow, it's brittle, and it breaks the second someone redesigns the checkout flow.

[WebMCP](https://github.com/webmachinelearning/webmcp/) is a proposal that offers a better option. Instead of making the agent reverse-engineer your UI, your app registers **tools**: named functions with a description and a JSON Schema for their inputs. The browser's agent can call these directly. If you've used MCP servers before, it's the same idea, except the "server" is the web page the user already has open.

Since v22, `@angular/core` has shipped experimental WebMCP APIs, and they fit really nicely with dependency injection. Almost nobody is talking about them, so let's dig in.

> Both the WebMCP spec and Angular's support for it are experimental. The APIs even have `Experimental` right in their names, and Angular says they can change outside of major versions. Everything here was written against Angular 22.3.

## What WebMCP looks like without Angular

At the lowest level, WebMCP is a browser API. You grab `document.modelContext` and call `registerTool`.

```ts
document.modelContext?.registerTool({
  name: 'searchCatalog',
  description: 'Searches the store catalog for products.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  },
  execute: async ({ query }) => {
    // ...get access to your app's state and services
  },
});
```

That "get access" part is the problem. A raw `execute` callback lives outside your app. It doesn't have access to your services, it doesn't know when the component that owns the data is gone, and you have to remember to unregister it yourself.

## What Angular adds

Angular wraps this browser API with a few things that end up mattering a lot:

- **`execute` runs in an injection context.** You can call `inject()` inside a tool and get your real services.
- **Tools are tied to an `Injector`'s lifecycle.** When the injector is destroyed, the tool is unregistered automatically, and any running call gets an aborted `AbortSignal`.
- **It's safe to ship everywhere.** During SSR, or in a browser without WebMCP, registration silently does nothing. You don't need any `if (isPlatformBrowser())` checks.
- **Types are inferred from your schema.** Write a JSON Schema for `inputSchema` and the arguments to `execute` are typed for you.

There are two APIs: `provideExperimentalWebMcpTools` for declaring tools as providers, and `declareExperimentalWebMcpTool` for registering one from inside an injection context. Let's build something with both.

## The demo: a store an agent can shop in

I'm reusing the e-commerce app from my [TanStack Query post](/post/recreating-tanstack-query-for-angular/). It's got a product catalog, product detail pages, and a cart. The goal is to let an agent handle "find me some wireless headphones under $100 and add two to my cart" without touching the DOM.

Demo Repo: [mhartington/angular-web-store/](https://github.com/mhartington/angular-web-store/)

### App-wide tools with `provideExperimentalWebMcpTools`

Search should be available everywhere, so it goes in the app config.

```ts
// app.config.ts
import { ApplicationConfig, provideExperimentalWebMcpTools } from '@angular/core';
import { getProducts } from './utils/api';

export const appConfig: ApplicationConfig = {
  providers: [
    provideExperimentalWebMcpTools([
      {
        name: 'searchCatalog',
        description:
          'Searches the store catalog. Returns matching products with their id, name, category, price, and stock.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search keywords, e.g. "wireless" or "electronics".' },
            maxPrice: { type: 'number', description: 'Optional max price in USD.' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        execute: async ({ query, maxPrice }) => {
          // Agents don't always follow the schema, so check at runtime too.
          if (typeof query !== 'string') throw new Error(`Invalid query: ${query}`);
          if (maxPrice !== undefined && !Number.isFinite(maxPrice)) {
            throw new Error(`Invalid maxPrice: ${maxPrice}`);
          }

          const { products } = await getProducts();
          const search = query.trim().toLowerCase();
          const results = products.filter(
            (product) =>
              (product.name.toLowerCase().includes(search) ||
                product.category.toLowerCase().includes(search)) &&
              (maxPrice === undefined || product.price <= maxPrice),
          );

          return {
            content: [{ type: 'text', text: JSON.stringify(results) }],
          };
        },
      },
    ]),
  ],
};
```

A few things to point out:

- `execute` is just an async function, so the search logic can live right inside it. Here it fetches the products and matches the query against each product's name *or* category, so "electronics" works as well as "wireless". It also runs in the injection context of whatever injector it was provided to (the root, in this case), so if your data lives in a service, you can call `inject()` here too.
- The `description` is the only documentation the agent gets, so it spells out what comes back: id, name, category, price, and stock. That tells the agent it can use the results in a follow-up call without guessing at their shape.
- Because of `required: ['query']`, `query` is typed as `string` and `maxPrice` as `number | undefined`. Add `additionalProperties: false` and the argument type is restricted to just those properties.
- **Angular does not validate the agent's input against the schema.** The types are a compile-time convenience, which is why both arguments are checked at runtime. `Number.isFinite` rejects strings like `"50"` as well as `NaN` and `Infinity`. Treat agent input like any other user input.
- `readOnlyHint: true` tells the agent this tool doesn't change anything. Agents may be more willing to call read-only tools without asking the user first.

### Route-scoped tools

Some tools only make sense on certain pages. Changing quantities or removing items only matters when the user is looking at their cart, so I only want those tools available on the `/cart` route. Route `providers` accept `EnvironmentProviders`, so `provideExperimentalWebMcpTools` works there too.

```ts
// app.routes.ts
import { inject, provideExperimentalWebMcpTools } from '@angular/core';
import { Routes } from '@angular/router';
import { QueryState } from './services/state.service';
import { removeFromCart, updateCartItem } from './utils/api';

export const routes: Routes = [
  // ...
  {
    path: 'cart',
    loadComponent: () =>
      import('./components/cart/cart.component').then((m) => m.CartComponent),
    providers: [
      provideExperimentalWebMcpTools([
        {
          name: 'updateCartItemQuantity',
          description: 'Changes the quantity of a product that is already in the cart.',
          inputSchema: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'The id of a product in the cart.' },
              quantity: { type: 'number', description: 'The new quantity. Must be at least 1.' },
            },
            required: ['productId', 'quantity'],
            additionalProperties: false,
          },
          execute: async ({ productId, quantity }) => {
            if (typeof productId !== 'string') throw new Error(`Invalid productId: ${productId}`);
            if (!Number.isInteger(quantity) || quantity < 1) {
              throw new Error(`Invalid quantity: ${quantity}`);
            }

            await updateCartItem(productId, quantity);
            inject(QueryState).invalidateQuery('cartData');

            return { content: [{ type: 'text', text: `Set quantity to ${quantity}.` }] };
          },
        },
        {
          name: 'removeCartItem',
          description: 'Removes a product from the cart.',
          inputSchema: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'The id of a product in the cart.' },
            },
            required: ['productId'],
            additionalProperties: false,
          },
          execute: async ({ productId }) => {
            if (typeof productId !== 'string') throw new Error(`Invalid productId: ${productId}`);

            await removeFromCart(productId);
            inject(QueryState).invalidateQuery('cartData');

            return { content: [{ type: 'text', text: 'Removed the item from the cart.' }] };
          },
        },
      ]),
    ],
  },
];
```

This is where running in an injection context pays off. After the API call, each tool injects the app's `QueryState` and invalidates the `cartData` query, which is the same thing the cart page does when the user clicks a button. The cart on screen refetches and updates, so the user sees the agent's changes as they happen.

Here's something that's easy to miss. By default, route injectors **aren't destroyed when you navigate away**, so these tools would still be registered after the user has left the cart. To clean them up, turn on `withAutoCleanupInjectors()`, which became stable in 22.2.

```ts
provideRouter(routes, withComponentInputBinding(), withAutoCleanupInjectors());
```

With that in place, the tools appear when the user opens their cart and disappear when they leave. The agent only sees tools that make sense for the current page, which also cuts down the number of tools it has to choose from.

### Tools inside components with `declareExperimentalWebMcpTool`

For tools that belong to a specific piece of state, I like keeping the tool right next to that state. `declareExperimentalWebMcpTool` registers a tool from any injection context, including a component's constructor, and removes it when that context is destroyed.

"Add this product to the cart" needs to know which product the user is looking at, and the `ProductDetail` component already has that loaded. So the tool goes right in the component.

```ts
// product-detail.component.ts
import { Component, declareExperimentalWebMcpTool, inject, input, signal } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { QueryState } from '../../services/state.service';
import { Product } from '../../types';
import { addToCart, getProduct } from '../../utils/api';

@Component({
  selector: 'app-product-detail',
  templateUrl: './product-detail.component.html',
})
export class ProductDetail {
  readonly quantity = signal(1);
  readonly id = input<string>();
  readonly queryState = inject(QueryState);
  readonly snackbar = inject(MatSnackBar);

  data = this.queryState.query<{ product: Product }>({
    key: `productDetail-${this.id()}`,
    queryFn: () => getProduct(this.id()!),
    enabled: this.id,
  });

  constructor() {
    declareExperimentalWebMcpTool({
      name: 'addCurrentProductToCart',
      description: 'Adds the product the user is currently viewing to their cart.',
      inputSchema: {
        type: 'object',
        properties: {
          quantity: { type: 'number', description: 'How many to add. Defaults to 1.' },
        },
        additionalProperties: false,
      },
      execute: async ({ quantity = 1 }) => {
        const product = this.data.value()?.product;
        if (!product) throw new Error('The product is still loading. Try again in a moment.');
        if (!Number.isInteger(quantity) || quantity < 1) {
          throw new Error(`Invalid quantity: ${quantity}`);
        }
        if (quantity > product.stock) {
          throw new Error(`Only ${product.stock} of ${product.name} are in stock.`);
        }

        await addToCart(product.id, quantity);
        this.queryState.invalidateQuery('cartData');
        this.snackbar.open(`Added ${quantity} × ${product.name} to cart`);

        return {
          content: [{ type: 'text', text: `Added ${quantity} × ${product.name} to the cart.` }],
        };
      },
    });
  }

  // ...the existing addToCart(), add(), and decrease() methods
}
```

A few things I like about this:

- **The tool reads the component's signals when it's called**, so it always uses the product that's on screen. There's no syncing to set up, and if the product hasn't loaded yet, the agent gets an error it can act on.
- **It can use the component's own data to say no.** The demo's products have a `stock` count, so the tool refuses to add more than are available and tells the agent why.
- **The user sees what happened.** The tool shows the same snackbar the "Add to cart" button does, and invalidating `cartData` updates the cart count in the navbar.
- **The lifecycle comes for free.** The tool goes away when the component is destroyed, so you don't need `withAutoCleanupInjectors()` here.

This works because only one `ProductDetail` is ever on the page at a time. More on why that matters next.

## Things to watch out for

### Tool names must be unique

WebMCP throws if the same tool name is registered twice. If you call `declareExperimentalWebMcpTool` in the constructor of a component that's rendered in a list, the second instance will blow up. Put tools in app providers, route providers, or root services. If a tool has to live on a component, make sure that component is only ever on the page once at a time.

### Respect the abort signal

When the owning injector is destroyed, Angular aborts the `signal` passed in the second argument to `execute`. If your tool does something long-running, pass it along.

```ts
execute: async ({ query }, { signal }) => {
  const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
  // ...
},
```

### Use annotations honestly

There are a few annotations you can set on a tool:

- `readOnlyHint`: the tool doesn't navigate, change the DOM, or change backend data.
- `untrustedContentHint`: the tool returns content you don't control, like user reviews or third-party data. **This one matters for prompt injection.** If your `getReviews` tool returns text that random users wrote, tell the agent it's untrusted.
- `debugging` (22.3): marks a tool as meant for a developer debugging the app with an agent, not for end users.

### Define an `outputSchema`

You can also give a tool an `outputSchema`, so the agent knows what shape of data it will get back. Angular doesn't check that your return value matches it, so keep the two in sync yourself.

## Trying it out

I'm not going to cover how to enable WebMCP here, as it's already covered by the [Chrome Team here](https://developer.chrome.com/docs/ai/webmcp). But the short version is to 

- Enable the flag in `chrome://flags/#enable-webmcp-testing`
- Install the [WebMCP Inspector extension](https://chromewebstore.google.com/detail/webmcp-model-context-tool/gbpdfapgefenggkahomfgkhfehlcenpd)

Once installed, you should be able to open the extension, and view the tools that can be called by your agent:

![WebMCP Demo](./imgs/demo.gif)

For unit tests, Angular's docs recommend a mock WebMCP implementation like [`@mcp-b/webmcp-polyfill`](https://www.npmjs.com/package/@mcp-b/webmcp-polyfill). It lets you register tools in a `TestBed` and call them directly, without a real agent.


## Wrapping up

What I like about this approach is that it doesn't add a new mental model. Tools are providers, they follow injector lifecycles, and they call your existing services. If you know Angular, you already know how to scope these.
