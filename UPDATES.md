# MonEXP – updates backlog

Ideas and requests waiting to be built. Each item gets a short plan and the owner's go-ahead before any code is written.

| # | Item | Status |
|---|---|---|
| 1 | Purchases for friends on my credit card | ✅ Built (11 Nov 2026) – "Bought for a friend" on Credit cards |
| 2 | Daily spending limit | ✅ Built (11 Nov 2026) – Profile → Preferences → Daily limit |
| 3 | Installments: All / I pay / I receive filter + monthly totals | ✅ Built (16 Nov 2026) |
| 4 | Bug: one month's installment amount changed other months | ✅ Fixed (16 Nov 2026) – "Only this month" by default; bills can be paid in parts with notes |
| 5 | "Back to this month" next to the month picker | ✅ Built (16 Nov 2026) |

---

## 1. Purchases for friends on my credit card

**Decided with the owner:** when extra charges are entered, **"Friend pays"** is ticked by default.

**Example:** Deepak bought a phone using my Flipkart Axis card because of the card discount, and he has to pay me back.

- Add a **"Bought for a friend"** entry: friend name, item, amount, which card it was charged to, and date.
- Two repayment types:
  - **One-time:** the friend owes the full amount.
  - **EMI:** if the purchase was converted to EMI on my card, the friend repays me the same installment each month.
    Track "X of Y paid", like existing installments.
- Optional field for **extra card charges** (EMI interest, processing fee + GST), with a choice of whether the
  friend pays them or I absorb them.
- It should show up in **People** (what the friend owes me), in **Credit cards** (the card bill or EMI includes it),
  and count in **"Balance incl. people"** on the Overview.
- **"Mark received"** for each repayment, with the pending amount updating automatically.

## 2. Daily spending limit

**Decided with the owner:** a **per-day** limit for **Daily spends only** – Sudden spends don't change.
**Off by default.** Exceeding it only shows a red dot / short note (design below).

Original request:

- A setting to **enable or disable** the limit. When disabled, nothing changes from today.
- When enabled, the user sets the **limit amount** and can change it anytime.
- Exceeding the limit **never blocks** adding a spend. It only shows a **small red dot** on the "Sudden spends"
  nav item and next to the spends total, plus a short note like **"₹1,200 over limit"**.
- ~~Open question: per day or per month?~~ → **Per day.**

**Proposed design when today goes over the limit:**
- Today's card: a slim bar under "Total today" that fills towards the limit (theme colour → amber from 80% → red when over),
  and a note **"₹80 over today's ₹300 limit"**.
- Calendar: days that went over get a **small red dot** in the corner.
- ~~Menu: a small red dot on "Daily spends"~~ – removed at the owner's request.
- Stats: "**3 days over limit** this month".
- Setting: Profile → Preferences → **Daily limit**: Off / On + amount (e.g. ₹300), changeable anytime.

## 3. Installments: filter and monthly totals

- Tabs **All / I pay / I receive**. "I pay" = my EMIs and monthly payments (Dad, Mom, SIP…); "I receive" = friends'
  EMIs and people paying me back.
- Cards for the month on screen: **I pay**, **I receive**, **Net** (I pay − I receive). They follow the tab and the month.

## 4. Bug: editing one month's installment amount changed other months

- Cause: Installments → Edit plan changed the plan's usual amount, which the page showed for every month and new months copied.
- Fix: a new amount applies to **only the month on screen** by default (that month's own row); the usual amount stays.
  "**[Month] and every month after**" changes the usual amount from that month on. Each card shows "This month" when it differs.
- Nice to have (built): a bill can be **paid in parts with notes** (Need to pay → Pay in parts, or on the installment card),
  e.g. Dad ₹10,000 = "Cash" ₹6,402 + "Paid his EB bill" ₹3,598 → fully paid. Parts are notes on that bill, so nothing is counted twice.
- Existing data on the live site: see the steps given to the owner (restore the usual ₹10,000, then record November in parts).

## 5. "Back to this month"

- Next to the month / year picker on every page that has one (phone too): shows when you're on another month and
  jumps back to the current month (or year on Year view). Hidden when you're already there.
