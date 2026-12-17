---
title: "Error boundaries in Angular: keeping flaky AI features from taking down your app"
date: 2026-12-16T13:51:49.275Z
thumbnail: ""
draft: true
---

Here's something I've learned building AI features into apps: the model *will* fail. It gets rate limited. It times out. It returns JSON that's almost right but missing a field. It returns a markdown table when you asked for a list. None of that is unusual, it's just what happens when you call an LLM a few thousand times a day.

The problem is what that failure does to the rest of the page. If the "AI summary" widget on a product page throws during rendering, it shouldn't take the product details, the price, and the add to cart button down with it. The summary is a nice extra. The add to cart button is the business.

React folks have had error boundaries for years. Angular didn't have a good answer for this until recently. In v22.2 and v22.3, Angular added error boundaries at both the template and the router level, and almost nobody has been talking about them. So let's fix that, using an AI feature as the example.

> **Heads up:** Both `@boundary` and router error boundaries are in [developer preview](https://angular.dev/reference/releases#developer-preview). They're usable today, but the API could still change before they're stable. Everything here was written against Angular 22.3.

## The setup: an AI product summary

I'm using the same store demo from my [WebMCP posts](/post/angular-webmcp/). Each product page now has an "AI summary" card that takes the product description and a few hundred reviews and asks a model for a short summary and some pros and cons.

<!-- TODO: link to demo repo -->

```ts
// ai-summary.ts
import { Component, input, resource } from '@angular/core';

interface ProductSummary {
  headline: string;
  pros: string[];
  cons: string[];
}

export class RateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Rate limited. Try again in ${retryAfterSeconds}s.`);
  }
}

@Component({
  selector: 'app-ai-summary',
  template: `
    <h3>{{ summary.value().headline }}</h3>
    <ul class="pros">
      @for (pro of summary.value().pros; track pro) {
        <li>{{ pro }}</li>
      }
    </ul>
    <ul class="cons">
      @for (con of summary.value().cons; track con) {
        <li>{{ con }}</li>
      }
    </ul>
  `,
})
export class AiSummary {
  readonly productId = input.required<string>();

  readonly summary = resource({
    params: () => ({ id: this.productId() }),
    loader: async ({ params, abortSignal }) => {
      const res = await fetch(`/api/products/${params.id}/summary`, { signal: abortSignal });
      if (res.status === 429) {
        throw new RateLimitError(Number(res.headers.get('Retry-After') ?? 30));
      }
      if (!res.ok) throw new Error(`Summary request failed: ${res.status}`);
      return (await res.json()) as ProductSummary;
    },
  });
}
```

<!-- TODO: add a loading state (e.g. wrap in @if (summary.hasValue())) so the template doesn't read value() while it's still loading -->

There are at least three ways this can break:

1. The API returns a 429 because we hit the model's rate limit.
2. The model call fails or times out, and the API returns a 500.
3. The model returns JSON without a `cons` array, so `summary.value().cons` is `undefined` and the `@for` blows up.

The first two show up as resource errors. Since v20, reading `value()` on a resource in an error state **throws**, and the thrown error keeps the original one in its `cause`. The third is a plain `TypeError` in the template. In all three cases, the error happens while Angular is rendering.

Before v22.2, any of those would go to the global `ErrorHandler`, and depending on where it happened, could leave the page half rendered.

## `@boundary` and `@error`

The fix is a new control flow block. Wrap the risky part of the template in `@boundary`, and give it an `@error` block to render instead if something inside throws.

```angular-html
<!-- product-detail.html -->
<app-product-info [product]="product()" />
<app-add-to-cart [product]="product()" />

@boundary {
  <app-ai-summary [productId]="product().id" />
} @error {
  <p class="muted">The AI summary isn't available right now.</p>
}
```

That's the whole idea. If anything in `AiSummary` throws, whether in its constructor, `ngOnInit`, a template binding, or an `effect`, Angular catches it at the boundary and renders the `@error` block. Product info and the cart button keep working.

### Letting users retry with `$reset`

Inside the `@error` block you get two implicit variables: `$error` is the caught error, and `$reset()` re-renders the original content.

```angular-html
@boundary {
  <app-ai-summary [productId]="product().id" />
} @error {
  <p class="muted">Couldn't generate a summary: {{ $error.message }}</p>
  <button (click)="$reset()">Try again</button>
}
```

For AI features, the retry button really matters. A lot of model failures are temporary, and the second attempt usually works. Resetting the boundary rebuilds the content, so `AiSummary` is created again and its resource starts a new request.

<!-- TODO: confirm in a running app that $reset() destroys and recreates AiSummary (and so re-runs the resource loader), rather than just re-running change detection on the existing instance -->

### Different fallbacks for different failures with `when`

A rate limit and a broken response should look different to the user. For a rate limit, I want to say "try again in a bit". For anything else, I just want to hide the card. You can have several `@error` blocks with a `when` condition. Angular checks them in order and uses the first match, and an `@error` block without `when` catches everything else.

```angular-html
@boundary {
  <app-ai-summary [productId]="product().id" />
} @error (let err; reset = $reset; when isRateLimited(err)) {
  <p class="muted">
    Lots of people are asking for summaries right now.
    Try again in {{ retryAfter(err) }} seconds.
  </p>
  <button (click)="reset()">Try again</button>
} @error {
  <p class="muted">The AI summary isn't available right now.</p>
}
```

```ts
// product-detail.ts
import { RateLimitError } from './ai-summary';

export class ProductDetail {
  // ...

  // Resource errors are wrapped, so the RateLimitError is in `cause`.
  isRateLimited(err: unknown) {
    return err instanceof Error && err.cause instanceof RateLimitError;
  }

  retryAfter(err: Error) {
    return (err.cause as RateLimitError).retryAfterSeconds;
  }
}
```

The `let err; reset = $reset` part gives the implicit variables names, which makes the `when` condition easier to read.

<!-- TODO: confirm `$error` is the ResourceValueError (with the RateLimitError as `cause`) and not the unwrapped error, by logging it in the demo -->

## "Shouldn't I just check `summary.error()`?"

Fair question. Resources already have an `error()` signal and a `status()`, and for errors you *expect*, you should use them. If you know the API returns a 429 sometimes, handling it inside the component with an `@if (summary.error())` is completely reasonable.

The boundary is for the errors you didn't plan for. Case 3 above, where the model decides to leave out `cons`, isn't a resource error at all. The fetch worked and the JSON parsed fine. It's just the wrong shape, and it blows up three levels deep in a template. With LLM output, this category of "valid but not what I expected" is huge, and you can't write an `@if` for every way a model can surprise you.

So my rule is to handle the failures you know about inside the component, and wrap the whole AI feature in a `@boundary` for the ones you don't. (You should also validate the model's output against a schema on the server. But a boundary is still a good last line of defense in the UI.)

## A couple of gotchas

**Projected content isn't covered by the component's own boundary.** If a wrapper component puts `@boundary` around its `<ng-content />`, errors from the projected content are **not** caught. Projected content belongs to the template that declares it. Put the boundary in the parent template, around the wrapper and its content.

```angular-html
<!-- ✅ catches errors from app-ai-summary -->
@boundary {
  <app-card title="AI summary">
    <app-ai-summary [productId]="product().id" />
  </app-card>
} @error {
  <p>Summary unavailable.</p>
}
```

**Errors in the `@error` block aren't caught by the same boundary.** If your fallback UI throws, the error goes to the next boundary up, or to the global `ErrorHandler`. Keep fallbacks simple.

<!-- TODO: check whether errors thrown from event handlers (e.g. a (click) inside the boundary) are caught. The docs only mention initialization and change detection, and none of the tests cover event listeners. -->

## Logging what boundaries catch

Just because the user didn't see a crash doesn't mean you shouldn't hear about it. With AI features, how often the boundary fires is a useful number in itself. When you swap models or change a prompt, you want to know if the "invalid shape" errors went up.

Errors caught by a boundary don't go through `handleError`. Instead, `ErrorHandler` now has an optional `onViewError` hook.

```ts
// app-error-handler.ts
import { ErrorDetails, ErrorHandler, Injectable, inject } from '@angular/core';
import { Telemetry } from './telemetry';

@Injectable()
export class AppErrorHandler implements ErrorHandler {
  private readonly telemetry = inject(Telemetry);

  handleError(error: unknown) {
    this.telemetry.crash(error);
  }

  onViewError(error: Error, details: ErrorDetails) {
    this.telemetry.caught(error, {
      component: details.declarationType.name,
      boundaryIn: details.boundary?.type.name,
    });
  }
}
```

`ErrorDetails` gives you the component or directive that threw (`declarationType` and `declarationInstance`), and the component where the boundary that caught it lives (`boundary.type`). There's also a `boundary.reset()` function, so you could even retry automatically from here, though I'd be careful not to create a retry loop with a model that keeps failing.

## Boundaries for dynamic components

If you're creating components yourself, say a "generative UI" setup where the model picks a component to render, the same protection is available through an `onError` option on `ViewContainerRef.createComponent` and `createComponent`.

```ts
this.vcr.createComponent(componentFromModel, {
  onError: (err, details) => {
    this.vcr.clear();
    this.vcr.createComponent(GenericFallbackCard);
  },
});
```

One thing to know: `onError` covers errors during rendering and change detection, but **not** errors thrown in the component's constructor. Those are thrown right away from `createComponent`, so wrap that call in a `try/catch` too.

## Error boundaries at the route level

Template boundaries protect part of a page. In v22.3 the router got the same idea for entire routes. Say the product page has a lazy-loaded "Ask about this product" chat page. If it falls over, I want the app's header, navigation, and cart to stay put, with an error message where the page would be.

First, enable it with `withErrorBoundaries`. Without it, `errorComponent` on a route is ignored.

```ts
// app.config.ts
import { ApplicationConfig, inject } from '@angular/core';
import { provideRouter, withComponentInputBinding, withErrorBoundaries } from '@angular/router';
import { routes } from './app.routes';
import { PageErrorFallback } from './page-error-fallback';
import { Telemetry } from './telemetry';

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(
      routes,
      withComponentInputBinding(),
      withErrorBoundaries({
        defaultErrorComponent: PageErrorFallback,
        onError: (error, details) => inject(Telemetry).caught(error, details),
      }),
    ),
  ],
};
```

Then set `errorComponent` on any route that should have its own fallback:

```ts
// app.routes.ts
import { AskFallback } from './ask/ask-fallback';

export const routes: Routes = [
  {
    path: 'products/:id/ask',
    loadComponent: () => import('./ask/ask-product'),
    errorComponent: AskFallback,
  },
];
```

The fallback is a regular component. It gets the caught error through an `error` input, and with `withComponentInputBinding()`, route params get bound too:

```ts
// ask-fallback.ts
@Component({
  selector: 'app-ask-fallback',
  template: `
    <h2>The product assistant is having a moment.</h2>
    <p>{{ error()?.message }}</p>
    <a [routerLink]="['/products', id()]">Back to the product</a>
  `,
  imports: [RouterLink],
})
export class AskFallback {
  readonly id = input<string>();
  readonly error = input<Error>();
}
```

A few things that are easy to miss:

- **`errorComponent` can't be lazy loaded**, even if the route's component is. Keep fallbacks small.
- **Route error boundaries only catch errors once the route's component exists.** That means component constructors, DI, lifecycle hooks, templates, and `resource()` loaders. Errors in guards and resolvers happen *before* the route is activated. Those are `NavigationError`s and still go through `withNavigationErrorHandler`.
- If the `errorComponent` itself throws, the outlet doesn't catch it again. The error goes to an enclosing `@boundary` or the global handler, so you can't end up in an infinite loop.

## Bonus: throwing `RedirectCommand`

There's one more change in this area. In v22.2, `RedirectCommand` became an `Error` subclass, so you can now **throw** it instead of returning it.

This is a nice fit for AI features behind sign-in or a usage quota. The chat page's resource can redirect directly when the API says the user is signed out:

```ts
// ask-product.ts
export class AskProduct {
  private readonly router = inject(Router);

  readonly history = resource({
    loader: async () => {
      const res = await fetch('/api/assistant/history');
      if (res.status === 401) {
        throw new RedirectCommand(this.router.parseUrl('/login'));
      }
      return res.json();
    },
  });
}
```

When a route error boundary catches a thrown `RedirectCommand`, it navigates to the redirect target instead of treating it as a crash. If no `errorComponent` is set up, the router also keeps it out of the global `ErrorHandler`, so a redirect doesn't show up in your crash reports.

It works in guards and resolvers too, which means helper functions can redirect without every caller having to pass a `UrlTree` back up:

```ts
// ai-quota.ts
export async function requireAiQuota() {
  // inject() only works synchronously, so grab everything before the first await.
  const quotaService = inject(QuotaService);
  const router = inject(Router);

  const quota = await quotaService.remaining();
  if (quota <= 0) {
    throw new RedirectCommand(router.parseUrl('/upgrade'));
  }
}

// app.routes.ts
{
  path: 'products/:id/ask',
  canActivate: [async () => { await requireAiQuota(); return true; }],
  loadComponent: () => import('./ask/ask-product'),
  errorComponent: AskFallback,
}
```

## Wrapping up

<!-- TODO: GIF showing the AI summary card failing (forced 429 / bad JSON) while the rest of the product page keeps working, then "Try again" succeeding -->

Error boundaries aren't flashy, but they change how comfortable I am shipping AI features. I don't have to anticipate every way a model can misbehave. I just decide which parts of the page are allowed to fail and wrap them. The core of the product stays solid, and the AI features can be experimental without putting the rest of the app at risk.

If you've got any AI-powered UI in your app, start by wrapping it in a `@boundary` with a retry button. It's three lines of template.
