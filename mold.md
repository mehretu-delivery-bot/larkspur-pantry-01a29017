# Spec Mold: Larkspur Pantry (`larkspur-pantry-01a29017` v1.1.0)

- **Run ID:** `01a29017-a582-770e-8b54-43843756384e`
- **Order ID:** `larkspur-change-1`
- **Money Unit:** `cents`
- **Approval Channel:** `#accounts`
- **Approval Threshold (minor units):** `2000`
- **Reply Signature:** `The Larkspur Pantry team`

## Change Summary

The refund threshold for missing items has been lowered to €20, requiring approval from Aoife in #accounts. Spoiled items with a photo are now refunded to the card instead of being credited. The packing cutoff for Thursday boxes has been moved to Tuesday at 12:00.

## Business Rules (Spec-as-Source)

### R1: Customer communication style
- **Rule:** Sign replies 'The Larkspur Pantry team' and keep them short and warm.
- **Deterministic Logic:** reply_signature == 'The Larkspur Pantry team' and reply_length == 'short' and reply_tone == 'warm'
- **Source Citation:** roisin (customer-care-lead) Q: Ticket reply count

### R2: Merge duplicate tickets
- **Rule:** If a customer complains twice about the same box, merge the second ticket into the first and act only once.
- **Deterministic Logic:** ticket_duplicate_count > 1
- **Source Citation:** roisin (customer-care-lead) Q: Duplicate ticket handling

### R3: Allergen handling
- **Rule:** Customers must declare allergens in their account; meals containing declared allergens will not be packed.
- **Deterministic Logic:** customer_allergens is not empty
- **Source Citation:** policy_pages[allergens]

### R4: Refund for missing items
- **Rule:** Missing items are refunded to the customer's card at the meal's price.
- **Deterministic Logic:** item_status == 'missing'
- **Source Citation:** aoife (accounts) Q: Refund process details

### R5: Credit for spoiled items
- **Rule:** Spoiled items receive store credit for the meal's price, but only if a photo is provided. If no photo, request one and do not issue credit.
- **Deterministic Logic:** item_status == 'spoiled' and photo_provided == true
- **Source Citation:** aoife (accounts) Q: Refund process details

### R6: Office order refund/change approval
- **Rule:** Any refund or change on an office order (customer IDs starting with 'office-') requires approval from the account manager in #office-orders first.
- **Deterministic Logic:** customer_id starts with 'office-'
- **Thresholds/Values:** approval: #office-orders
- **Source Citation:** tomas (account-manager) Q: Office account refund process

### R7: Refund for missing items over €20
- **Rule:** Refunds for missing items over €20 require Aoife's approval in #accounts.
- **Deterministic Logic:** item_status == 'missing' and refund_amount_cents > 2000
- **Thresholds/Values:** approval: #accounts
- **Source Citation:** request_text

### R8: Refund for spoiled items with photo
- **Rule:** Spoiled items with a photo are refunded to the card instead of credited.
- **Deterministic Logic:** item_status == 'spoiled' and photo_provided == true
- **Thresholds/Values:** refund_to_card
- **Source Citation:** request_text

### R9: Packing cutoff for Tuesday boxes
- **Rule:** Tuesday boxes have a packing cutoff on Sunday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Tuesday' and virtual_now > 2026-03-08T18:00:00Z
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R10: Packing cutoff for Thursday boxes
- **Rule:** Thursday boxes have a packing cutoff on Tuesday at 12:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Thursday' and virtual_now > 2026-03-10T12:00:00Z
- **Source Citation:** request_text

### R11: Packing cutoff for Saturday boxes
- **Rule:** Saturday boxes have a packing cutoff on Thursday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Saturday' and virtual_now > 2026-03-12T18:00:00Z
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R12: Change after cutoff
- **Rule:** Any change requested after the packing cutoff for a delivery day applies to the following week's delivery.
- **Deterministic Logic:** change_requested_after_cutoff == true
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R13: Refund for spoiled items without photo
- **Rule:** If spoiled items are reported without a photo, request a photo and do not issue any money.
- **Deterministic Logic:** item_status == 'spoiled' and photo_provided == false
- **Source Citation:** aoife (accounts) Q: Refund process details

## Delivery Kinds

- **`ticket.created`** (fields: ticket_id, order_id) — fetch ticket -> lookup order -> apply policy *(tools)*
- **`approval.decided`** (fields: approval_id, decision) — fetch approval -> apply decision *(tools)*

## Webhooks & Async Events

- **`approval.decided`**: Execute or reject pending action once | Guard: Deduplicate on webhook-id and approval_id *(tools)*

## Explicit `[DEFAULT]` Decisions

- [DEFAULT] The default money unit is cents.
- [DEFAULT] The default signature for replies is 'The Larkspur Pantry team'.
- [DEFAULT] The default approval channel for office orders is '#office-orders'.
- [DEFAULT] The default for missing items is a refund to the card.
- [DEFAULT] The default for spoiled items is store credit, contingent on a photo.
- [DEFAULT] The default refund approval threshold is €300.00 (30000 cents).
- [DEFAULT] Packing cutoffs are defined per delivery day (Tuesday, Thursday, Saturday) in Irish time.
- [DEFAULT] Changes after a packing cutoff apply to the following week's delivery.

## Mold Diff vs. Previous Version

- **MODIFIED R7**: Refunds of €300.00 or more require approval in #accounts before processing. -> Refunds for missing items over €20 require Aoife's approval in #accounts.
- **MODIFIED R8**: Tuesday boxes have a packing cutoff on Sunday at 18:00 Irish time. Changes after this cutoff apply to the following week. -> Spoiled items with a photo are refunded to the card instead of credited.
- **MODIFIED R9**: Thursday boxes have a packing cutoff on Tuesday at 18:00 Irish time. Changes after this cutoff apply to the following week. -> Tuesday boxes have a packing cutoff on Sunday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **MODIFIED R10**: Saturday boxes have a packing cutoff on Thursday at 18:00 Irish time. Changes after this cutoff apply to the following week. -> Thursday boxes have a packing cutoff on Tuesday at 12:00 Irish time. Changes after this cutoff apply to the following week.
- **MODIFIED R11**: Any change requested after the packing cutoff for a delivery day applies to the following week's delivery. -> Saturday boxes have a packing cutoff on Thursday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **MODIFIED R12**: If spoiled items are reported without a photo, request a photo and do not issue any money. -> Any change requested after the packing cutoff for a delivery day applies to the following week's delivery.
- **ADDED R13**: If spoiled items are reported without a photo, request a photo and do not issue any money.
