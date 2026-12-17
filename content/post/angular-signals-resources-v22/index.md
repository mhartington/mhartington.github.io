---
title: "Signals all the way down: debounced signals, route resources, and HttpClient.query()"
date: 2026-12-16T13:51:49.275Z
thumbnail: ""
draft: true
---

A while back I wrote about [recreating TanStack Query in Angular](/post/recreating-tanstack-query-for-angular/). Part of the point of that post was that Angular had signals, but async data still meant either RxJS or writing a bunch of glue code yourself.

With Angular v22, that's mostly not true anymore. `resource()` is now stable, and a handful of smaller additions landed around it. On their own they don't sound like much, but together they let you build a lot of async UI without a single `pipe()`. Most of them barely got a mention in the release posts, so I wanted to walk through the ones I've actually been using.

To keep it concrete, I'm adding an AI-powered search box to the store demo from my [WebMCP post](/post/angular-webmcp/). As you type, it searches the catalog and then streams back a short "shopping assistant" summary of the results from an LLM. Five years ago this would have been a wall of `debounceTime`, `distinctUntilChanged`, `switchMap`, and `takeUntil`. Let's see what it looks like now.

> **Heads up:** Not all of this is stable. `resource()` is stable as of v22. `debounced()` is **experimental**, and route resources are in **developer preview**. I'll call out which is which as we go. Everything was written against Angular 22.3.

## Step 1: Debouncing with `debounced()`

The first thing every search box needs is debouncing. In v22 there's a built-in `debounced()` function in `@angular/core` (experimental).

```ts
import { Component, debounced, signal } from '@angular/core';

@Component({
  selector: 'app-search',
  template: `<input (input)="query.set($any($event.target).value)" placeholder="Ask the store..." />`,
})
export class Search {
  readonly query = signal('');
  readonly debouncedQuery = debounced(this.query, 300);
}
```

The interesting part is that `debounced()` doesn't return a signal. It returns a **`Resource`**. `value()` is the last settled value, and `status()` tells you whether a new value is still waiting on the timer: it's `'loading'` while the timer counts down and `'resolved'` once it settles.

That sounds like a small detail, but it means "the user is still typing" is now a status you can read and react to like any other async state. That'll come in handy in a second.

You can also pass a function instead of a number to control the delay yourself. The Angular docs have a nice example that waits longer for short queries, since the user is probably still typing:

```ts
readonly debouncedQuery = debounced(this.query, (value, last) => {
  if (last.status === 'error') return; // retry immediately after an error
  const ms = value.length < 3 ? 500 : 200;
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
});
```

Like most signal-based APIs, it needs an injection context, and its timer is cleaned up automatically when the component is destroyed.

## Step 2: Chaining resources with `chain()`

Now we want to search the catalog whenever the debounced query changes. In v22, a resource's `params` function receives a context object with a `chain()` helper:

```ts
import { resource } from '@angular/core';

readonly results = resource({
  params: ({ chain }) => chain(this.debouncedQuery) || undefined,
  loader: ({ params: query, abortSignal }) => fetchProducts(query, abortSignal),
});
```

`chain(otherResource)` reads that resource's value **and passes its status along**:

- If the upstream resource is `loading`, this resource is `loading` too, and its loader doesn't run.
- If it's `idle`, this one goes `idle`.
- If it errored, this one errors.
- If it's resolved, you get the value back.

Since `debouncedQuery` is a resource, `results.isLoading()` is now `true` from the moment the user starts typing, not just once the HTTP request goes out. The spinner shows up immediately, and it's driven by one status instead of two booleans I have to keep in sync. The `|| undefined` on the end turns an empty search box into `undefined` params, which makes the resource go `idle` instead of searching for `""`.

There's also a new `ResourceParamsStatus` class. You can `throw ResourceParamsStatus.LOADING` (or `.IDLE`) from a `params` function to force a status yourself, or throw any `Error` to put the resource into an error state. `chain()` is built on the same mechanism, which is how it can stop the params function partway through.

## Step 3: `HttpClient.query()`

What should `catalog.search()` actually send? Search requests tend to outgrow query strings: filters, price ranges, sort options, maybe a vector embedding. The usual workaround is a `POST`, but then you've lost the fact that it's a read. Caches, retries, and Angular's SSR transfer cache all treat `POST` as a write.

Angular 22.3 adds `HttpClient.query()` for the HTTP `QUERY` method. It's like `GET`, except it can send a body.

```ts
import { HttpClient } from '@angular/common/http';
import { Service, inject } from '@angular/core';

@Service()
export class CatalogService {
  private readonly http = inject(HttpClient);

  search(query: string) {
    return this.http.query<Product[]>('/api/products/search', {
      text: query,
      filters: { inStock: true },
      limit: 12,
    });
  }
}
```

The signature mirrors `post()`: `query<T>(url, body, options?)`. Angular's SSR transfer cache now caches `QUERY` requests by default, just like `GET` and `HEAD`. You get cached reads on the server without the `includePostRequests` workaround.

<!-- TODO: link to the HTTP QUERY RFC (the commit message says "RFC 10008"; confirm the number/link) and note backend support (Node/Express, Nitro/Analog, proxies/CDNs) -->

`query()` returns an `Observable`, so I use `rxResource` for this one. There's still no `pipe()` in sight:

```ts
import { rxResource } from '@angular/core/rxjs-interop';

readonly results = rxResource({
  params: ({ chain }) => chain(this.debouncedQuery) || undefined,
  stream: ({ params: query }) => this.catalog.search(query),
});
```

<!-- TODO: verify whether httpResource({ method: 'QUERY', ... }) works end to end. `HttpResourceRequest.method` is typed as a plain string, so it likely does, which would remove the rxResource here. -->

## Step 4: Streaming the AI summary with `resource({ stream })`

Now for the AI part. Once we have results, I want to send them and the query to an LLM and stream back a couple of sentences like "These three hoodies match. The second one is the only one under $50 in medium."

A regular `loader` resolves once. LLM responses come in chunk by chunk, which is exactly what the `stream` option is for. A stream loader returns a signal of `{ value }` or `{ error }` items, and the resource updates every time that signal changes.

```ts
import { resource, signal, ResourceStreamItem } from '@angular/core';

readonly summary = resource({
  params: ({ chain }) => {
    const products = chain(this.results);
    if (!products?.length) return undefined;
    return { query: this.debouncedQuery.value(), products };
  },
  stream: async ({ params, abortSignal }) => {
    const out = signal<ResourceStreamItem<string>>({ value: '' });

    const res = await fetch('/api/shopping-assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: abortSignal,
    });

    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    (async () => {
      let text = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += value;
          out.set({ value: text });
        }
      } catch (err) {
        if (!abortSignal.aborted) out.set({ error: err as Error });
      }
    })();

    return out;
  },
});
```

<!-- TODO: implement /api/shopping-assistant (Analog API route or Express) that streams plain text from the Claude API. Keep it short; link to code in the demo repo. -->

The nice part is everything I *didn't* have to write:

- **Cancellation is built in.** If the user keeps typing, `debouncedQuery` goes back to `loading`, `chain()` pushes that through `results` into `summary`, and the resource aborts `abortSignal`. The old LLM request is cancelled, and you stop paying for tokens nobody will read.
- **One status for the whole pipeline.** `summary.isLoading()` is true while the user is typing, while search is running, and while we wait for the first token.

And here's the template:

```html
@if (results.isLoading()) {
  <p>Searching...</p>
}

@if (summary.hasValue()) {
  <p class="assistant">{{ summary.value() }}</p>
}

@for (product of results.value(); track product.id) {
  <app-product-card [product]="product" />
}
```

<!-- TODO: GIF of typing "blue hoodie under 50", spinner, results, streaming summary; then typing more and the summary restarting -->

## Step 5: Route resources

The search box lives in a component, but the same ideas work for page-level data too. In v22.2 the router got **route resources** (developer preview), which is basically resolvers rebuilt on top of `Resource`.

Turn them on with `withRouterResources()`:

```ts
provideRouter(routes, withComponentInputBinding(), withRouterResources());
```

Then define resources right on the route:

```ts
import { Resource, inject, resource } from '@angular/core';
import { Routes, nonBlocking } from '@angular/router';

export const routes: Routes = [
  {
    path: 'products/:id',
    component: ProductDetail,
    resources: (ctx) => {
      const catalog = inject(CatalogService);
      return {
        product: resource({
          params: () => ctx.params()['id'],
          loader: ({ params: id }) => catalog.getProduct(id),
        }),
        // Don't hold up navigation for the AI-generated "pairs well with" section.
        recommendations: nonBlocking(
          resource({
            params: ({ chain }) => chain(ctx.resources()['product'] as Resource<Product>)?.category,
            loader: ({ params: category }) => catalog.recommend(category),
          }),
        ),
      };
    },
  },
];
```

<!-- TODO: check that chaining a sibling resource via ctx.resources() works. The docs only show *ancestor* resources in ctx.resources(). If not, chain inside a child route or compute recommendations in the component. -->

What makes this better than resolvers:

- **Parallel by default.** Resolvers run parent, then child, then grandchild. Route resources across the whole matched route tree start at the same time, and a child resource that depends on a parent's data can `chain()` off it instead of waiting.
- **`nonBlocking()` for slow stuff.** Blocking resources are bound to component inputs as plain values (`input.required<Product>()`). Non-blocking ones are bound as the full `Resource<T>`, so the component can show a skeleton while AI recommendations load.
- **Reload without navigating again.** Call `.reload()` on a resource from `ActivatedRoute.resources` and it refetches without re-running guards.

If a blocking resource throws a `RedirectCommand` (for example, product not found), the router redirects instead of erroring.

## Bonus: Skip the double fetch with `id`

One more small v22 addition: give a `resource()` an `id` and Angular stores its resolved value in `TransferState` during SSR, so the browser starts with the resolved value instead of fetching again during hydration.

```ts
readonly featured = resource({
  loader: () => this.catalog.featured(),
  id: 'home-featured-products',
});
```

The `id` has to be unique in your app and the same on the server and client. The data ends up serialized in the HTML, so **don't** put an `id` on resources that load per-user data, like a cart, if your rendered pages might be cached or shared.

## Why this matters for AI-written code

I'll end with a slightly selfish point. In my [AI setup post](/post/angular-ai-setup/), I mentioned that agents mix old and new Angular patterns constantly. RxJS is where that hurts the most. I've lost count of how many times an agent has used `mergeMap` where it needed `switchMap`, forgotten `distinctUntilChanged`, or leaked a subscription.

The code in this post has fewer ways to go wrong. Cancellation comes from the `abortSignal` instead of picking the right operator, and loading state comes from `chain()` instead of hand-managed booleans. When I ask an agent to "add a debounced search," I now point it at `debounced()` and `resource()` in my project's `CLAUDE.md`. What comes back is much more likely to be right the first time, and much easier for me to review.

<!-- TODO: add the CLAUDE.md snippet, e.g. "For async data use resource()/httpResource(); use debounced() instead of RxJS debounceTime; use chain() for dependent resources." -->

## Wrapping up

None of these features is huge on its own, which is probably why they haven't gotten much attention. But together, `debounced()`, `chain()`, `stream`, `HttpClient.query()`, and route resources cover most of what I used to reach for RxJS or TanStack Query for. Just keep in mind which pieces are still experimental or in developer preview before building anything big on them.
