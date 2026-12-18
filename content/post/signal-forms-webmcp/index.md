---
title: Signal Forms and WebMCP
date: '2026-12-18T13:51:49.275Z'
thumbnail: ''
draft: false
atUri: at://did:plc:7kwylbxx56yro6aqz3oh5d2s/site.standard.document/3n4xl5p34fa2q
---

In the [last post](/post/angular-webmcp/) we turned an Angular app into a set of tools an AI agent can call with WebMCP. Writing those tools by hand works, but you end up writing a JSON Schema for every one of them, and that gets old fast.

So let's look at the part of Angular's WebMCP support that I think is the most interesting. A Signal Form can register **itself** as a WebMCP tool. Angular builds the schema from your form model, works out which fields are required from your validators, submits the form when the agent calls the tool, and sends any validation errors back to the agent so it can try again.

The forms you already have become the agent's API.

> This is experimental, just like the WebMCP APIs from part one. Signal Forms themselves became stable in v22, but the WebMCP integration is still `provideExperimental`.

## Why forms?

Forms are where agents struggle the most today. Think about what an agent has to do to fill out a typical checkout form by driving the DOM:

1. Find each input, often with no useful label.
2. Type into it and hope the masking/formatting logic doesn't fight back.
3. Deal with custom dropdowns that aren't real `<select>`s.
4. Click submit.
5. Take a screenshot to figure out if anything turned red, and why.

All of those steps can fail. But all the information the agent needs is already in your code: the shape of the data, which fields are required, what counts as valid, and what to do on submit. Signal Forms keep all of that in one place, which makes it easy for Angular to hand it to an agent.

## Enabling WebMCP

There are two steps. First, enable the feature at the root.

```ts
// app.config.ts
import { ApplicationConfig } from '@angular/core';
import { provideExperimentalWebMcpForms } from '@angular/forms/signals';

export const appConfig: ApplicationConfig = {
  providers: [provideExperimentalWebMcpForms()],
};
```

Second, opt in specific forms with the `experimentalWebMcpTool` option. Nothing gets exposed unless you ask for it, which is the right default.

Here's the checkout page from the store demo. It's a single form with the shipping address, and submitting it places the order:

```ts
// checkout.component.ts
import { Component, inject, signal } from '@angular/core';
import { form, FormField, FormRoot, pattern, required } from '@angular/forms/signals';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router } from '@angular/router';
import { QueryState } from '../../services/state.service';
import { checkout, type ShippingAddress } from '../../utils/api';

@Component({
  selector: 'app-checkout',
  templateUrl: './checkout.component.html',
  imports: [FormRoot, FormField],
})
export class CheckoutComponent {
  private readonly queryState = inject(QueryState);
  private readonly router = inject(Router);
  private readonly snackbar = inject(MatSnackBar);

  private readonly shippingAddress = signal<ShippingAddress>({
    street: '',
    city: '',
    state: '',
    country: '',
    zip: '',
  });

  protected readonly checkoutForm = form(
    this.shippingAddress,
    (address) => {
      required(address.street, { message: 'Street address is required.' });
      required(address.city, { message: 'City is required.' });
      required(address.state, { message: 'State is required.' });
      required(address.country, { message: 'Country is required.' });
      required(address.zip, { message: 'ZIP code is required.' });
      pattern(address.zip, /^\d{5}$/, { message: 'ZIP code must be 5 digits.' });
    },
    {
      experimentalWebMcpTool: {
        name: 'placeOrder',
        description:
          'Places an order for everything in the cart, shipped to the given address, and charges the saved credit card.',
        annotations: { consequentialHint: true },
      },
      submission: { action: () => this.placeOrder() },
    },
  );

  private async placeOrder() {
    try {
      await checkout(this.shippingAddress());
    } catch {
      this.snackbar.open('Failed to place order. Please try again.');
      // Returning an error (instead of only showing a snackbar) is what lets the agent know it failed.
      return { kind: 'serverError', message: "Couldn't place the order. Please try again." };
    }

    this.queryState.invalidateQuery('cartData');
    await this.router.navigate(['/']);
    return undefined;
  }
}
```

The template doesn't change at all. It's the same form the user fills out, with `[formRoot]` on the `<form>` and a `[formField]` on each input:

```html
<!-- checkout.component.html (trimmed) -->
<form [formRoot]="checkoutForm">
  <label for="street">Street Address</label>
  <input id="street" type="text" [formField]="checkoutForm.street" />

  <label for="city">City</label>
  <input id="city" type="text" [formField]="checkoutForm.city" />

  <!-- state, country, and zip follow the same pattern -->

  <button type="submit" [disabled]="checkoutForm().invalid() || checkoutForm().submitting()">
    {{ checkoutForm().submitting() ? 'Processing...' : 'Place Order' }}
  </button>
</form>
```

Compared to the version without WebMCP, the only changes are the `experimentalWebMcpTool` option, better validation messages, and returning an error from `placeOrder()`. There's no hand-written schema and no `execute` function.

## What the agent sees

Angular looks at the model's initial value and the validators and registers a tool with this input schema:

```json
{
  "type": "object",
  "properties": {
    "street": { "type": "string" },
    "city": { "type": "string" },
    "state": { "type": "string" },
    "country": { "type": "string" },
    "zip": { "type": "string" }
  },
  "required": ["street", "city", "state", "country", "zip"],
  "additionalProperties": false
}
```

It also sets an output schema of `{ success: boolean, errors?: string[] }`.

Notice that `required` in the schema comes from your `required()` validators. You declare the rule once, and both the UI and the agent follow it.

Nested objects and arrays work too. A `lineItems: [{ sku: '', qty: 1 }]` field becomes an `array` of `object`s with the right property types.

## What happens when the agent calls it

When the agent calls `placeOrder`, Angular:

1. Sets the form's value to the agent's arguments.
2. Calls `submit()` on the form, which runs validation and then your `submission.action`.
3. Returns `{ success: true }`, or `{ success: false, errors: [...] }` with each error formatted as `fieldPath: message`.

Calling the tool doesn't go through the submit button. So even though the button is disabled while the form is invalid, the agent can still submit an invalid form, and gets the validation errors back. If it sends a ZIP code like `"1234"`, it gets this:

```json
{
  "success": false,
  "errors": ["zip: ZIP code must be 5 digits."]
}
```

The agent can read that, fix the ZIP code, and call the tool again. You get that retry loop for free.

**Your validation messages are now prompts.** The demo's checkout originally used bare `required()` calls. That's fine for a person, who can see which field turned red, but an agent only gets the text. "ZIP code must be 5 digits" tells both of them exactly what to fix. If you've been putting off writing good error messages, now you have a reason to do it.

The same goes for errors after validation passes. My first version of `placeOrder()` caught a failed checkout and just showed a snackbar. A person sees the snackbar, but the agent would have been told `{ success: true }`, because the action didn't return anything. Keeping the snackbar for the user and also returning the error gives the agent this:

```json
{
  "success": false,
  "errors": ["Couldn't place the order. Please try again."]
}
```

The error isn't attached to a field, so there's no `fieldPath:` prefix, just the message. And when the order goes through, the page navigates away, the component is destroyed, and the `placeOrder` tool goes away with it.

The form's values are also updated as it runs, so the user sees the agent's input fill in the actual form fields on the page. That's a big deal for trust. The agent isn't doing something invisible in the background. It's filling out the same form the user would.

## Safety annotations

Angular sets two of the WebMCP annotations for you on form tools, and the reasoning is worth knowing:

- **`readOnlyHint: false`, always.** A form changes the page by definition. If it didn't, how would a user interact with it? So Angular never marks a form tool as read-only.
- **`untrustedContentHint: false`, always.** The only content a form tool returns is Angular's success/error structure and *your* validation messages, which you control.

The one annotation Angular *doesn't* guess is `consequentialHint`, because only you know whether a form saves a draft or charges a credit card. The checkout form places a real order, so it sets `consequentialHint: true`. A form that only saves a draft or updates a filter wouldn't.

The [WebMCP spec](https://webmachinelearning.github.io/webmcp/#dom-toolannotations-consequentialhint) describes a consequential tool as one whose actions are "significant, real-world, or non-reversible, e.g., booking a flight or transferring money." The point of the hint is that agents "can selectively enforce mandatory user confirmation prompts before executing high-stakes tools." So for the checkout form, the agent can stop and ask the user before it actually places the order.

Note the word "can." The hint doesn't force a confirmation prompt; that's up to the agent. And since a malicious site could just leave the hint off, agents can't rely on it alone. It's still worth setting honestly. It's the one signal you have to tell the agent "make sure the user really wants this."

## Things to watch out for

### Schema inference needs real initial values

Angular builds the schema from the model's **initial value**, so:

- `null` or `undefined` fields can't be inferred. Use `''`, `0`, or `false`.
- Empty arrays can't be inferred. Start with at least one item (`tags: ['']`) so Angular knows the element type.

If it can't infer the schema, Angular throws an error that names the form. This is the main thing you might have to change in existing forms. If your model starts with `null` for "not chosen yet", you'll need to rethink that a bit.

### Async validators don't block the agent

By default, async validators (`validateAsync`, `validateHttp`) don't block submission. The submit action runs before they finish, so the agent **won't see their errors**. If something like "is this username taken?" matters, check it inside `submission.action` too and throw or return an error there.

### One instance at a time

Tool names have to be unique, and a form registers its tool when the component is created. If a form component can appear twice on the page at once (two address forms, or a form inside a list), the second registration fails. Keep agent-enabled forms on components that only render once at a time.

## Wrapping up

![Signal Forms with WebMCP](./imgs/demo.gif)

This feels like one of those low effort/big wins that any app can have. No additional schema or tool function. Just a form, decent validation messages, and a small bit of config. Your agent can not use your form reliably without making the experience worse or humans.
