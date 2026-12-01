import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { Prisma } from "@prisma/client";
import { createTRPCRouter, orgProcedure } from "@/server/trpc";
import { createJournalEntry, voidJournalEntry } from "@/server/services/accounting.service";
import { autoMatchBankAccount } from "@/server/services/reconciliation.service";
import { detectDuplicates } from "@/server/services/statement-parser.service";

const PAGE_SIZE = 50;

/**
 * A CREATED line posted its own journal entry. Excluding or restoring it must
 * void that entry (void, don't delete) — otherwise the money stays in the
 * books and "Create entry" would post it a second time.
 */
async function voidCreatedEntry(
  db: Parameters<typeof voidJournalEntry>[0],
  organisationId: string,
  userId: string,
  line: { status: string; journalLineId: string | null }
) {
  if (line.status !== "CREATED" || !line.journalLineId) return;
  const jl = await db.journalLine.findUnique({
    where: { id: line.journalLineId },
    select: { journalEntry: { select: { id: true, isVoid: true } } },
  });
  if (jl && !jl.journalEntry.isVoid) {
    await voidJournalEntry(db, jl.journalEntry.id, organisationId, userId, "Bank statement line undone");
  }
}

export const bankAccountsRouter = createTRPCRouter({
  // ── List bank accounts for the org ─────────────────────────────────────────
  list: orgProcedure.query(async ({ ctx }) => {
    const accounts = await ctx.db.bankAccount.findMany({
      where: { organisationId: ctx.organisationId },
      include: {
        chartAccount: { select: { id: true, code: true, name: true, normalBalance: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    if (accounts.length === 0) return [];

    // `currentBalance` is a stored column that nothing maintains, so we don't
    // trust it — the live book balance is computed from journal lines, and the
    // total statement-line count lets the UI call an account "Reconciled" only
    // when at least one line has actually been imported.
    const accountIds = accounts.map((a) => a.id);
    const chartIds = accounts.map((a) => a.accountId);

    const [bookAgg, lineAgg] = await Promise.all([
      ctx.db.journalLine.groupBy({
        by: ["accountId"],
        where: {
          accountId: { in: chartIds },
          journalEntry: { organisationId: ctx.organisationId, isVoid: false },
        },
        _sum: { debit: true, credit: true },
      }),
      ctx.db.bankStatementLine.groupBy({
        by: ["bankAccountId", "status"],
        where: { bankAccountId: { in: accountIds } },
        _count: { id: true },
      }),
    ]);

    const bookByChart = new Map<string, { debit: number; credit: number }>();
    for (const g of bookAgg)
      bookByChart.set(g.accountId, {
        debit: Number(g._sum.debit ?? 0),
        credit: Number(g._sum.credit ?? 0),
      });

    const linesByBank = new Map<string, { total: number; unmatched: number }>();
    for (const g of lineAgg) {
      const cur = linesByBank.get(g.bankAccountId) ?? { total: 0, unmatched: 0 };
      cur.total += g._count.id;
      if (g.status === "UNMATCHED") cur.unmatched += g._count.id;
      linesByBank.set(g.bankAccountId, cur);
    }

    return accounts.map((a) => {
      const b = bookByChart.get(a.accountId) ?? { debit: 0, credit: 0 };
      const balance =
        a.chartAccount.normalBalance === "DEBIT"
          ? b.debit - b.credit
          : b.credit - b.debit;
      const lines = linesByBank.get(a.id) ?? { total: 0, unmatched: 0 };
      return {
        ...a,
        // Recomputed live; the stored column is never updated.
        currentBalance: new Prisma.Decimal(balance),
        statementLineCounts: { total: lines.total, unmatched: lines.unmatched },
      };
    });
  }),

  // ── Create a bank account ────────────────────────────────────────────────
  create: orgProcedure
    .input(
      z.object({
        name: z.string().min(1),
        chartAccountId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Verify the chart account belongs to this org and is an ASSET
      const chartAccount = await ctx.db.chartAccount.findFirst({
        where: {
          id: input.chartAccountId,
          organisationId: ctx.organisationId,
          type: "ASSET",
          isArchived: false,
        },
      });
      if (!chartAccount) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Chart account not found or is not an ASSET account",
        });
      }

      return ctx.db.bankAccount.create({
        data: {
          organisationId: ctx.organisationId,
          name: input.name,
          accountId: input.chartAccountId,
        },
        include: {
          chartAccount: { select: { id: true, code: true, name: true } },
        },
      });
    }),

  // ── Get a single bank account with recent lines ──────────────────────────
  getById: orgProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const account = await ctx.db.bankAccount.findFirst({
        where: { id: input.id, organisationId: ctx.organisationId },
        include: {
          chartAccount: { select: { id: true, code: true, name: true, type: true } },
          statementLines: {
            orderBy: { date: "desc" },
            take: 20,
            include: {
              journalLine: {
                include: {
                  journalEntry: { select: { id: true, description: true, date: true } },
                },
              },
            },
          },
        },
      });
      if (!account) throw new TRPCError({ code: "NOT_FOUND" });
      return account;
    }),

  // ── Import statement lines from CSV ────────────────────────────────────────
  importStatementLines: orgProcedure
    .input(
      z.object({
        bankAccountId: z.string(),
        lines: z.array(
          z.object({
            date: z.date(),
            description: z.string(),
            // decimal string to avoid float issues
            amount: z.string().trim().regex(/^-?\d+(\.\d{1,4})?$/, "Amount must be a number like -12.50"),
          })
        ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Verify ownership
      const bankAccount = await ctx.db.bankAccount.findFirst({
        where: { id: input.bankAccountId, organisationId: ctx.organisationId },
      });
      if (!bankAccount) throw new TRPCError({ code: "NOT_FOUND" });

      // Dedupe against this account's existing statement lines so re-importing the
      // same statement file doesn't create duplicate rows (which would double-count
      // spend and break the reconciliation balance). Comparison is date + amount +
      // description similarity, mirroring the CSV/PDF import path.
      const existingRows = await ctx.db.bankStatementLine.findMany({
        where: { bankAccountId: input.bankAccountId },
        select: { id: true, date: true, description: true, amount: true },
      });
      const existing = existingRows.map((e) => ({
        id: e.id,
        date: e.date,
        description: e.description,
        amount: Number(e.amount),
      }));

      const incoming = input.lines.map((line) => ({
        date: line.date.toISOString().slice(0, 10),
        description: line.description,
        amount: Number(line.amount),
        // `type` isn't used by detectDuplicates; derive from sign as a placeholder.
        type: (Number(line.amount) < 0 ? "DEBIT" : "CREDIT") as "DEBIT" | "CREDIT",
      }));

      const { safe, duplicates } = detectDuplicates(incoming, existing);

      const data = safe.map((t) => {
        const orig = input.lines[incoming.indexOf(t)];
        return {
          bankAccountId: input.bankAccountId,
          date: orig.date,
          description: orig.description,
          amount: new Prisma.Decimal(orig.amount),
          status: "UNMATCHED" as const,
        };
      });

      const result =
        data.length > 0
          ? await ctx.db.bankStatementLine.createMany({ data })
          : { count: 0 };

      return { count: result.count, skippedDuplicates: duplicates.length };
    }),

  // ── Paginated statement lines, optional status filter ────────────────────
  getStatementLines: orgProcedure
    .input(
      z.object({
        bankAccountId: z.string(),
        status: z
          .enum(["UNMATCHED", "MATCHED", "EXCLUDED", "CREATED"])
          .optional(),
        page: z.number().min(1).default(1),
      })
    )
    .query(async ({ ctx, input }) => {
      // Verify ownership
      const bankAccount = await ctx.db.bankAccount.findFirst({
        where: { id: input.bankAccountId, organisationId: ctx.organisationId },
        select: { id: true },
      });
      if (!bankAccount) throw new TRPCError({ code: "NOT_FOUND" });

      const where = {
        bankAccountId: input.bankAccountId,
        ...(input.status ? { status: input.status } : {}),
      };

      const [total, lines] = await Promise.all([
        ctx.db.bankStatementLine.count({ where }),
        ctx.db.bankStatementLine.findMany({
          where,
          include: {
            journalLine: {
              include: {
                journalEntry: { select: { id: true, description: true, date: true } },
                account: { select: { id: true, code: true, name: true } },
              },
            },
          },
          orderBy: { date: "desc" },
          skip: (input.page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
        }),
      ]);

      return { lines, total, pages: Math.ceil(total / PAGE_SIZE) };
    }),

  // ── Auto-match algorithm ─────────────────────────────────────────────────
  autoMatch: orgProcedure
    .input(z.object({ bankAccountId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Verify ownership
      const bankAccount = await ctx.db.bankAccount.findFirst({
        where: { id: input.bankAccountId, organisationId: ctx.organisationId },
        select: { id: true },
      });
      if (!bankAccount) throw new TRPCError({ code: "NOT_FOUND" });

      const count = await autoMatchBankAccount(
        ctx.db,
        input.bankAccountId,
        ctx.organisationId
      );
      return { matched: count };
    }),

  // ── Manually match a statement line to a journal line ─────────────────────
  matchLine: orgProcedure
    .input(
      z.object({
        bankStatementLineId: z.string(),
        journalLineId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Verify statement line belongs to org
      const statementLine = await ctx.db.bankStatementLine.findFirst({
        where: {
          id: input.bankStatementLineId,
          bankAccount: { organisationId: ctx.organisationId },
        },
        include: { bankAccount: { select: { accountId: true } } },
      });
      if (!statementLine) throw new TRPCError({ code: "NOT_FOUND" });
      if (statementLine.status !== "UNMATCHED") {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Line is ${statementLine.status.toLowerCase()}, not unmatched` });
      }

      // Verify journal line belongs to org
      // …and must post to this bank's own account, and not already be
      // reconciled against another statement line (one payment, one match).
      const journalLine = await ctx.db.journalLine.findFirst({
        where: {
          id: input.journalLineId,
          accountId: statementLine.bankAccount.accountId,
          journalEntry: { organisationId: ctx.organisationId, isVoid: false },
        },
        select: { id: true, _count: { select: { bankStatementLines: true } } },
      });
      if (!journalLine) throw new TRPCError({ code: "NOT_FOUND", message: "Journal line not found for this bank account" });
      if (journalLine._count.bankStatementLines > 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "That journal line is already matched to another statement line" });
      }

      return ctx.db.bankStatementLine.update({
        where: { id: input.bankStatementLineId },
        data: { status: "MATCHED", journalLineId: input.journalLineId },
      });
    }),

  // ── Unmatch a matched line ────────────────────────────────────────────────
  unmatchLine: orgProcedure
    .input(z.object({ bankStatementLineId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const statementLine = await ctx.db.bankStatementLine.findFirst({
        where: {
          id: input.bankStatementLineId,
          bankAccount: { organisationId: ctx.organisationId },
        },
      });
      if (!statementLine) throw new TRPCError({ code: "NOT_FOUND" });
      if (statementLine.status !== "MATCHED") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Line is not matched" });
      }

      return ctx.db.bankStatementLine.update({
        where: { id: input.bankStatementLineId },
        data: { status: "UNMATCHED", journalLineId: null },
      });
    }),

  // ── Exclude a line (bank charges, etc.) ──────────────────────────────────
  excludeLine: orgProcedure
    .input(z.object({ bankStatementLineId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const statementLine = await ctx.db.bankStatementLine.findFirst({
        where: {
          id: input.bankStatementLineId,
          bankAccount: { organisationId: ctx.organisationId },
        },
      });
      if (!statementLine) throw new TRPCError({ code: "NOT_FOUND" });
      await voidCreatedEntry(ctx.db, ctx.organisationId, ctx.session.user.id, statementLine);

      return ctx.db.bankStatementLine.update({
        where: { id: input.bankStatementLineId },
        data: { status: "EXCLUDED", journalLineId: null },
      });
    }),

  // ── Restore an excluded/matched line back to UNMATCHED ───────────────────
  restoreLine: orgProcedure
    .input(z.object({ bankStatementLineId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const statementLine = await ctx.db.bankStatementLine.findFirst({
        where: {
          id: input.bankStatementLineId,
          bankAccount: { organisationId: ctx.organisationId },
        },
      });
      if (!statementLine) throw new TRPCError({ code: "NOT_FOUND" });
      await voidCreatedEntry(ctx.db, ctx.organisationId, ctx.session.user.id, statementLine);

      return ctx.db.bankStatementLine.update({
        where: { id: input.bankStatementLineId },
        data: { status: "UNMATCHED", journalLineId: null },
      });
    }),

  // ── Create a journal entry for an unmatched line ─────────────────────────
  createJournalForLine: orgProcedure
    .input(
      z.object({
        bankStatementLineId: z.string(),
        accountId: z.string(), // contra account
        description: z.string().min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Load the statement line
      const statementLine = await ctx.db.bankStatementLine.findFirst({
        where: {
          id: input.bankStatementLineId,
          bankAccount: { organisationId: ctx.organisationId },
          status: "UNMATCHED",
        },
        include: {
          bankAccount: { select: { accountId: true } },
        },
      });
      if (!statementLine) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Statement line not found or not UNMATCHED",
        });
      }

      const amount = Number(statementLine.amount);
      const bankChartAccountId = statementLine.bankAccount.accountId;

      // Build a balanced 2-line journal entry
      // Positive amount = money in → debit bank account, credit contra
      // Negative amount = money out → debit contra, credit bank account
      let lines: { accountId: string; debit?: number; credit?: number; description?: string }[];

      if (amount > 0) {
        lines = [
          { accountId: bankChartAccountId, debit: amount, description: input.description },
          { accountId: input.accountId, credit: amount, description: input.description },
        ];
      } else {
        const absAmount = Math.abs(amount);
        lines = [
          { accountId: input.accountId, debit: absAmount, description: input.description },
          { accountId: bankChartAccountId, credit: absAmount, description: input.description },
        ];
      }

      const entry = await createJournalEntry(ctx.db, {
        organisationId: ctx.organisationId,
        userId: ctx.session.user.id,
        date: statementLine.date,
        description: input.description,
        source: "BANK_IMPORT",
        lines,
      });

      // Find the journal line that corresponds to the bank account and link it
      const bankJournalLine = entry.lines.find(
        (l) => l.accountId === bankChartAccountId
      );

      if (bankJournalLine) {
        await ctx.db.bankStatementLine.update({
          where: { id: input.bankStatementLineId },
          data: { status: "CREATED", journalLineId: bankJournalLine.id },
        });
      }

      return entry;
    }),

  // ── Reconciliation summary ────────────────────────────────────────────────
  getReconciliationSummary: orgProcedure
    .input(z.object({ bankAccountId: z.string() }))
    .query(async ({ ctx, input }) => {
      const bankAccount = await ctx.db.bankAccount.findFirst({
        where: { id: input.bankAccountId, organisationId: ctx.organisationId },
        include: {
          chartAccount: { select: { id: true, code: true, name: true, normalBalance: true } },
        },
      });
      if (!bankAccount) throw new TRPCError({ code: "NOT_FOUND" });

      // Count and sum by status
      const statusGroups = await ctx.db.bankStatementLine.groupBy({
        by: ["status"],
        where: { bankAccountId: input.bankAccountId },
        _count: { id: true },
        _sum: { amount: true },
      });

      // Compute book balance from journal lines for the bank's chart account
      const bookBalanceResult = await ctx.db.journalLine.aggregate({
        where: {
          accountId: bankAccount.accountId,
          journalEntry: { organisationId: ctx.organisationId, isVoid: false },
        },
        _sum: { debit: true, credit: true },
      });

      const totalDebits = Number(bookBalanceResult._sum.debit ?? 0);
      const totalCredits = Number(bookBalanceResult._sum.credit ?? 0);
      const bookBalance =
        bankAccount.chartAccount.normalBalance === "DEBIT"
          ? totalDebits - totalCredits
          : totalCredits - totalDebits;

      const summary = {
        UNMATCHED: { count: 0, sum: 0 },
        MATCHED: { count: 0, sum: 0 },
        EXCLUDED: { count: 0, sum: 0 },
        CREATED: { count: 0, sum: 0 },
      };

      for (const group of statusGroups) {
        summary[group.status] = {
          count: group._count.id,
          sum: Number(group._sum.amount ?? 0),
        };
      }

      // The bank/statement side is every non-excluded line (UNMATCHED + MATCHED
      // + CREATED). EXCLUDED are deliberate exclusions and count on neither side.
      const bankBalance =
        summary.UNMATCHED.sum + summary.MATCHED.sum + summary.CREATED.sum;

      // Difference the UI can act on: 0 means the book and the statement agree.
      const difference = bookBalance - bankBalance;

      return {
        summary,
        bankBalance,
        bookBalance,
        difference,
      };
    }),

  // ── Unmatched journal lines for this bank's chart account ─────────────────
  getUnmatchedJournalLines: orgProcedure
    .input(
      z.object({
        bankAccountId: z.string(),
        page: z.number().min(1).default(1),
      })
    )
    .query(async ({ ctx, input }) => {
      const bankAccount = await ctx.db.bankAccount.findFirst({
        where: { id: input.bankAccountId, organisationId: ctx.organisationId },
        select: { accountId: true },
      });
      if (!bankAccount) throw new TRPCError({ code: "NOT_FOUND" });

      const where = {
        accountId: bankAccount.accountId,
        journalEntry: { organisationId: ctx.organisationId, isVoid: false },
        bankStatementLines: { none: {} },
      };

      const [total, lines] = await Promise.all([
        ctx.db.journalLine.count({ where }),
        ctx.db.journalLine.findMany({
          where,
          include: {
            journalEntry: { select: { id: true, description: true, date: true, reference: true } },
            account: { select: { id: true, code: true, name: true } },
          },
          orderBy: { journalEntry: { date: "desc" } },
          skip: (input.page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
        }),
      ]);

      return { lines, total, pages: Math.ceil(total / PAGE_SIZE) };
    }),
});
