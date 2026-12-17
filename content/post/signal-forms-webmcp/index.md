---
title: "Forms that AI agents can fill out: Signal Forms and WebMCP"
date: 2026-12-15T13:51:49.275Z
thumbnail: ""
draft: true
---

In the [last post](/post/angular-webmcp/) we turned an Angular app into a set of tools an AI agent can call with WebMCP. Writing those tools by hand works, but you end up writing a JSON Schema for every one of them, and that gets old fast.

So let's look at the part of Angular's WebMCP support that I think is the most interesting. A Signal Form can register **itself** as a WebMCP tool. Angular builds the schema from your form model, works out which fields are required from your validators, submits the form when the agent calls the tool, and sends any validation errors back to the agent so it can try again.

The forms you already have become the agent's API.

> **Heads up:** This is experimental, just like the WebMCP APIs from part one. Signal Forms themselves became stable in v22, but the WebMCP integration is still `provideExperimental...`. Written against Angular 22.3.

## Why forms?

Forms are where agents struggle the most today. Think about what an agent has to do to fill out a typical checkout form by driving the DOM:

1. Find each input, often with no useful label.
2. Type into it and hope the masking/formatting logic doesn't fight back.
3. Deal with custom dropdowns that aren't real `<select>`s.
4. Click submit.
5. Take a screenshot to figure out if anything turned red, and why.

Every one of those steps can fail. But all the information the agent needs is already in your code: the shape of the data, which fields are required, what counts as valid, and what to do on submit. Signal Forms keep all of that in one place, which makes it easy for Angular to hand it to an agent.

## Turning it on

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

Here's the shipping address step from the store demo:

```ts
// shipping-form.ts
import { Component, inject, signal } from '@angular/core';
import { form, required, pattern, FormField } from '@angular/forms/signals';
import { CheckoutService } from './checkout.service';

@Component({
  selector: 'app-shipping-form',
  imports: [FormField],
  templateUrl: './shipping-form.html',
})
export class ShippingForm {
  private readonly checkout = inject(CheckoutService);

  private readonly model = signal({
    fullName: '',
    street: '',
    city: '',
    state: '',
    zip: '',
    giftWrap: false,
  });

  readonly shippingForm = form(
    this.model,
    (f) => {
      required(f.fullName, { message: 'Full name is required.' });
      required(f.street, { message: 'Street address is required.' });
      required(f.city, { message: 'City is required.' });
      required(f.state, { message: 'State is required.' });
      required(f.zip, { message: 'ZIP code is required.' });
      pattern(f.zip, /^\d{5}$/, { message: 'ZIP code must be 5 digits.' });
    },
    {
      experimentalWebMcpTool: {
        name: 'setShippingAddress',
        description: 'Sets the shipping address for the current order.',
      },
      submission: {
        action: async (form) => {
          await this.checkout.saveShipping(form().value());
        },
      },
    },
  );
}
```

<!-- TODO: show shipping-form.html with the [formField] bindings -->

That's all it takes. There's no hand-written schema and no `execute` function.

## What the agent sees

Angular looks at the model's initial value and the validators and registers a tool with this input schema:

```json
{
  "type": "object",
  "properties": {
    "fullName": { "type": "string" },
    "street": { "type": "string" },
    "city": { "type": "string" },
    "state": { "type": "string" },
    "zip": { "type": "string" },
    "giftWrap": { "type": "boolean" }
  },
  "required": ["fullName", "street", "city", "state", "zip"],
  "additionalProperties": false
}
```

It also sets an output schema of `{ success: boolean, errors?: string[] }`.

Notice that `required` in the schema comes from your `required()` validators. You declare the rule once, and both the UI and the agent follow it.

Nested objects and arrays work too. A `lineItems: [{ sku: '', qty: 1 }]` field becomes an `array` of `object`s with the right property types.

## What happens when the agent calls it

When the agent calls `setShippingAddress`, Angular:

1. Sets the form's value to the agent's arguments.
2. Calls `submit()` on the form, which runs validation and then your `submission.action`.
3. Returns `{ success: true }`, or `{ success: false, errors: [...] }` with each error formatted as `fieldPath: message`.

So if the agent sends a ZIP code like `"1234"`, it gets this back:

```json
{
  "success": false,
  "errors": ["zip: ZIP code must be 5 digits."]
}
```

The agent can read that, fix the ZIP code, and call the tool again. You get that retry loop for free.

**Your validation messages are now prompts.** A message like "Invalid" isn't much use to a person, and it's even less use to an agent. "ZIP code must be 5 digits" tells both of them exactly what to fix. If you've been putting off writing good error messages, now you have a reason to do it.

The form's values are also updated as it runs, so the user sees the agent's input fill in the actual form fields on the page. That's a big deal for trust. The agent isn't doing something invisible in the background. It's filling out the same form the user would.

## Safety annotations

Angular sets two of the WebMCP annotations for you on form tools, and the reasoning is worth knowing:

- **`readOnlyHint: false`, always.** A form changes the page by definition. If it didn't, how would a user interact with it? So Angular never marks a form tool as read-only.
- **`untrustedContentHint: false`, always.** The only content a form tool returns is Angular's success/error structure and *your* validation messages, which you control.

The one annotation Angular *doesn't* guess is `consequentialHint`, because only you know whether a form saves a draft or charges a credit card. For something like the final "place order" form, set it.

```ts
experimentalWebMcpTool: {
  name: 'placeOrder',
  description: 'Places the order and charges the saved payment method.',
  annotations: { consequentialHint: true },
},
```

<!-- TODO: link to the Chrome WebMCP discussion on consequentialHint semantics and how agents are expected to treat it (e.g. ask the user to confirm) -->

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

<!-- TODO: GIF of an agent filling the shipping form, getting the ZIP error, and retrying -->

What sells me on this is how little new code it needs. I didn't write a schema, a tool function, or any glue code. I wrote a normal Signal Form with decent validation messages, added five lines of config, and an agent can now use it reliably. Any work you put into making the form better for people, like clearer errors and stricter validation, also makes it better for the agent.

If you have Signal Forms in your app already, try turning this on for one simple form and point an agent at it. Just remember this is all still experimental, so expect the API to change.
