# Acceptance gates on a ticket

A ticket states a business requirement and the gates that show it is met. A gate is one line of the
ticket's description that opens with a tag, after an optional list mark:

```
Customers get one receipt per order.

- [machine] Placing the same order twice sends one receipt
- [machine] A refunded order sends no receipt
- [person] The receipt wording reads well on a phone
```

| Tag | Who can check it |
| --- | --- |
| `[machine]` | A check the run executes: a test the candidate adds or an existing suite |
| `[person]` | Only a person: wording, look, a judgement call |

The tag is matched without regard to case. A tag anywhere else in a line is prose. The title is never
a gate. No other tag is a gate.

## Where each part lives

- **Sesh holds the gates.** They are part of the description, so the ticket's `text_hash` covers them and
  editing one returns the ticket to open. Sesh needs no new field.
- **Symphony records and shows them.** At reservation the controller records, for each approved line,
  whether it is a machine or a person gate (never its words), beside the line's topics and file mentions.
  The run's QA view counts them and labels each row.
- **Ariadne points to the code.** `scope` takes the requirement's words and predicts the files it brings
  up (see `deploy/POLICY.md`, predicted scope).

## What a gate decides today

Nothing is refused or delivered because of a gate. This is the first step: the gates are stated in one
format and recorded with the run.

- A **machine gate** is shown against the final checks as a whole. Passing checks do not prove one
  particular gate; a reviewer's structured link (`quality-evidence.md`) or a red-then-green contract case
  ties a gate to a test.
- A **person gate** is shown as waiting. Symphony cannot settle it.
- A ticket with **no gates** runs as before, and its QA view says so.

Tickets written before this format are trusted as they are.
