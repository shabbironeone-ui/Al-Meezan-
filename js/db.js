/* Shared data layer: ERP.db. Load AFTER supabase-js, config.js, ui.js. One client for the whole app. */
window.ERP = window.ERP || {};
ERP.db = (function () {
  const C = window.ERP_CONFIG;
  const sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_KEY);

  const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
  const saleTotalAmount = row => {
    const salesAmount = Number(row && row.sales_amt);
    if (row && row.sales_amt != null && Number.isFinite(salesAmount)) {
      return salesAmount + (Number(row.processing_fee) || 0);
    }
    const totalAmount = Number(row && row.total_amt);
    return row && row.total_amt != null && Number.isFinite(totalAmount) ? totalAmount : 0;
  };
  const saleContractTotal = rows => {
    const originals = rows.filter(row => !row.return_of_id);
    const returns = rows.filter(row => row.return_of_id);
    const itemTotal = originals.reduce((sum, row) => sum + saleTotalAmount(row), 0);
    const storedTotals = originals.map(row => Number(row.total_amt));
    const allTotalsPresent = storedTotals.length > 0 && storedTotals.every(Number.isFinite);
    const repeatedContractTotal = allTotalsPresent
      && storedTotals.length > 1
      && storedTotals.every(amount => amount === storedTotals[0])
      ? storedTotals[0]
      : storedTotals.reduce((sum, amount) => sum + (Number.isFinite(amount) ? amount : 0), 0);
    const gross = allTotalsPresent ? Math.max(itemTotal, repeatedContractTotal) : itemTotal;
    return gross + returns.reduce((sum, row) => sum + saleTotalAmount(row), 0);
  };

  /* Reads ALL rows page by page (fixes the silent 1000-row limit). `build` may add filters; ALWAYS pass a stable `order`. */
  async function fetchAll(table, { select = "*", order, ascending = true, build } = {}) {
    const size = C.PAGE_SIZE; let from = 0, out = [];
    for (;;) {
      let q = sb.from(table).select(select);
      if (build) q = build(q);
      if (order) q = q.order(order, { ascending });
      const rows = must(await q.range(from, from + size - 1));
      out = out.concat(rows);
      if (rows.length < size) return out;
      from += size;
    }
  }

  /* Real DB column names, taken from your schema export. */
  const SOWDOWO = "S/O D/O W/O";
  const VOUCHER_TABLE = { expense: "expenses", payment: "payments", contra: "contra", general_receipt: "general_receipts" };
  const BACKUP_TABLES = { customers: "account_no", receipts: "id", sales: "id", stock_ledger: "id", product_master: "product_id",
    purchase_detail: "id", expenses: "id", payments: "id", contra: "id", general_receipts: "id", app_settings: "id" };

  return {
    sb, fetchAll, must,

    async settings() {
      const rows = await fetchAll("app_settings", { build: q => q.eq("is_active", true), order: "sort_order" });
      const by = c => rows.filter(r => String(r.category || "").trim().toUpperCase() === String(c || "").trim().toUpperCase());
      const names = c => [...new Set(by(c).map(r => String(r.display_name || "").trim()).filter(Boolean))];
      const cash = names("PAY_MODE");
      const bank = names("BANK");
      const all = [...new Set([...cash, ...bank])];
      return { rows, by, names, paymentModes: { cash, bank, all } };
    },

    customers: {
      list: () => fetchAll("customers", { order: "account_no" }),
      async get(accNo) {
        return must(await sb.from("customers").select("*").eq("account_no", String(accNo).trim()).maybeSingle());
      },
      async save(c) {
        const row = { ...c }; if ("sowdowo" in row) { row[SOWDOWO] = row.sowdowo; delete row.sowdowo; }
        return must(await sb.from("customers").upsert(row, { onConflict: "account_no" }).select());
      },
      /* Uses the DB sequence from 01_foundation.sql (no duplicates). */
      async nextAccountNo() { return must(await sb.rpc("next_customer_account_no")); },
      /* new customer: CAF + sr_no assigned by the database (create_customer in 05_customers.sql) */
      async create(c) { return must(await sb.rpc("create_customer", { p: c })); },
      async update(accNo, fields) {
        const r = must(await sb.from("customers").update(fields).eq("account_no", String(accNo).trim()).select());
        if (!r.length) throw new Error("Not saved: customer not found or you do not have permission"); return r;
      },
      async remove(accNo) {
        const r = must(await sb.from("customers").delete().eq("account_no", String(accNo).trim()).select());
        if (!r.length) throw new Error("Not deleted: you do not have permission"); return r;
      },
      async peekNextNo() { return must(await sb.rpc("peek_next_customer_no")); },
      async balances(customerRows) {
        const [customers, sales, summary] = await Promise.all([
          customerRows ? Promise.resolve(customerRows) : fetchAll("customers", { order: "account_no" }),
          fetchAll("sales", {
            select: "account_no,sales_amt,processing_fee,total_amt,advance,return_of_id",
            order: "id"
          }),
          fetchAll("v_customer_balance", { select: "account_no,received", order: "account_no" })
        ]);
        const receivedByAccount = new Map(summary.map(row => [
          String(row.account_no || "").trim(),
          Number(row.received) || 0
        ]));
        const balances = new Map();
        const getBalance = accountNo => {
          const key = String(accountNo || "").trim();
          if (!balances.has(key)) balances.set(key, { account_no: key, total_sale: 0, balance: 0 });
          return balances.get(key);
        };
        const salesByAccount = new Map();
        sales.forEach(row => {
          if (!row.account_no) return;
          const account = String(row.account_no).trim();
          if (!salesByAccount.has(account)) salesByAccount.set(account, []);
          salesByAccount.get(account).push(row);
        });
        salesByAccount.forEach((rows, account) => {
          getBalance(account).total_sale = saleContractTotal(rows);
        });
        return customers.map(customer => {
          const account = String(customer.account_no || "").trim();
          const balance = balances.get(account);
          const totalSale = balance ? balance.total_sale : 0;
          const received = receivedByAccount.get(account) || 0;
          return {
            ...customer,
            total_sale: totalSale,
            received,
            balance: totalSale - received
          };
        });
      },
      sowdowoOf: c => c[SOWDOWO]
    },

    receipts: {
      list: ({ from, to, accNo } = {}) => fetchAll("receipts", { order: "date", ascending: false, build: q => {
        if (from) q = q.gte("date", from); if (to) q = q.lte("date", to); if (accNo) q = q.eq("account_no", String(accNo).trim()); return q; } }),
      async add(rows) { return must(await sb.from("receipts").insert(rows).select()); },
      async update(id, fields) { const r = must(await sb.from("receipts").update(fields).eq("id", id).select()); if (!r.length) throw new Error("Not saved: you do not have permission"); return r; },
      async existing(vouchers) { return must(await sb.from("receipts").select("voucher_no").in("voucher_no", vouchers)).map(x => x.voucher_no); },
      async nextBankRecoveryVoucherNo(date, reserved = []) {
        const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(date || ""));
        if (!match) throw new Error("Select a valid receipt date before generating a receipt number");
        const period = match[2] + match[1].slice(-2);
        const prefix = "online " + period;
        const rows = await fetchAll("receipts", {
          select: "voucher_no",
          order: "voucher_no",
          build: q => q.ilike("voucher_no", prefix + "%")
        });
        const pattern = new RegExp("^online\\s*" + period + "(\\d+)$", "i");
        let serial = 0;
        rows.forEach(row => {
          const found = pattern.exec(String(row.voucher_no || "").trim());
          if (found) serial = Math.max(serial, Number(found[1]) || 0);
        });
        reserved.forEach(value => {
          const found = pattern.exec(String(value || "").trim());
          if (found) serial = Math.max(serial, Number(found[1]) || 0);
        });
        return prefix + String(serial + 1).padStart(2, "0");
      },
      async remove(ids) { const r = must(await sb.from("receipts").delete().in("id", ids).select("id")); if (r.length !== ids.length) throw new Error("Only " + r.length + " of " + ids.length + " deleted (permission)"); }
    },

    cashSaleReceipts: {
      defaultNo(invoiceNo) { return "CS-" + String(invoiceNo || "").trim().replace(/^INV-/i, ""); },
      async get(invoiceNo) {
        const { data, error } = await sb.from("cash_sale_receipt_numbers").select("invoice_no,receipt_no")
          .eq("invoice_no", String(invoiceNo).trim()).maybeSingle();
        if (error) throw new Error(error.message);
        return data;
      },
      async list(invoiceNos) {
        const rows = [];
        for (let i = 0; i < invoiceNos.length; i += 150) {
          const batch = [...new Set(invoiceNos.slice(i, i + 150).map(value => String(value).trim()).filter(Boolean))];
          if (!batch.length) continue;
          rows.push(...must(await sb.from("cash_sale_receipt_numbers").select("invoice_no,receipt_no").in("invoice_no", batch)));
        }
        return rows;
      },
      async suggest(invoiceNo) {
        const invoice = String(invoiceNo || "").trim();
        const saved = await this.get(invoice);
        if (saved) return saved.receipt_no;
        const base = this.defaultNo(invoice);
        let candidate = base, suffix = 2;
        while (suffix <= 100) {
          const [receiptNos, mapped] = await Promise.all([
            ERP.db.receipts.existing([candidate]),
            sb.from("cash_sale_receipt_numbers").select("invoice_no").eq("receipt_no", candidate).maybeSingle()
          ]);
          if (mapped.error) throw new Error(mapped.error.message);
          if (!receiptNos.length && !mapped.data) return candidate;
          candidate = base + "-" + suffix++;
        }
        throw new Error("Could not generate an unused receipt number");
      },
      async save(invoiceNo, receiptNo) {
        const invoice = String(invoiceNo || "").trim();
        const value = String(receiptNo || "").trim() || await this.suggest(invoice);
        if (!invoice) throw new Error("Invoice number is required");
        const duplicateReceipts = await ERP.db.receipts.existing([value]);
        if (duplicateReceipts.length) throw new Error("Receipt number " + value + " is already used");
        const { data: duplicate, error: duplicateError } = await sb.from("cash_sale_receipt_numbers")
          .select("invoice_no").eq("receipt_no", value).maybeSingle();
        if (duplicateError) throw new Error(duplicateError.message);
        if (duplicate && String(duplicate.invoice_no) !== invoice) throw new Error("Receipt number " + value + " is already used");
        return must(await sb.from("cash_sale_receipt_numbers").upsert({
          invoice_no: invoice, receipt_no: value, updated_at: new Date().toISOString()
        }, { onConflict: "invoice_no" }).select());
      }
    },

    products: {
      list: () => fetchAll("product_master", { order: "product_id" }),
      async save(p) { return must(await sb.from("product_master").upsert(p, { onConflict: "product_id" }).select()); },
      async remove(id) { const r = must(await sb.from("product_master").delete().eq("product_id", id).select()); if (!r.length) throw new Error("Not deleted: you do not have permission"); return r; },
      newId: () => "PRD-" + Date.now().toString(36).toUpperCase()
    },

    purchases: {
      /* newest first, max 1500 lines. {from,to,supplier,po} */
      async recent({ from, to, supplier, po } = {}) {
        let q = sb.from("purchase_detail").select("*").order("purchase_date", { ascending: false }).order("id", { ascending: true });
        if (from) q = q.gte("purchase_date", from); if (to) q = q.lte("purchase_date", to);
        if (supplier) q = q.eq("supplier", supplier); if (po) q = q.eq("po_num", po);
        return must(await q.limit(1500));
      },
      async returnedQuantities(ids) {
        const totals = new Map();
        for (let i = 0; i < ids.length; i += 150) {
          const batch = ids.slice(i, i + 150).map(String);
          if (!batch.length) continue;
          const rows = must(await sb.from("purchase_detail").select("return_of_id,qty").in("return_of_id", batch));
          rows.forEach(row => totals.set(String(row.return_of_id), (totals.get(String(row.return_of_id)) || 0) - (Number(row.qty) || 0)));
        }
        return totals;
      },
      async createReturn(purchaseId, qty, date, reason) {
        return must(await sb.rpc("create_purchase_return", {
          p_purchase_id: purchaseId, p_qty: qty, p_return_date: date, p_reason: reason
        }));
      },
      /* head: {purchase_date, supplier, warehouse, po_num?}  replace=true edits an existing PO (lines and stock-in replaced together) */
      async save(head, items, replace = false) { return must(await sb.rpc("save_purchase", { p_head: head, p_items: items, p_replace: replace })); },
      async remove(po) { return must(await sb.rpc("delete_purchase", { p_po: po })); }
    },

    sales: {
      totalAmount: saleTotalAmount,
      contractTotal: saleContractTotal,
      list: ({ accNo } = {}) => fetchAll("sales", { order: "id", build: q => accNo ? q.eq("account_no", String(accNo).trim()) : q }),
      async recent({ from, to } = {}) {
        return fetchAll("sales", {
          order: "id",
          ascending: false,
          build: q => {
            q = q.order("date", { ascending: false });
            if (from) q = q.gte("date", from);
            if (to) q = q.lte("date", to);
            return q;
          }
        });
      },
      async returnedQuantities(ids) {
        const totals = new Map();
        for (let i = 0; i < ids.length; i += 150) {
          const batch = ids.slice(i, i + 150).map(String);
          if (!batch.length) continue;
          const rows = must(await sb.from("sales").select("return_of_id,qty").in("return_of_id", batch));
          rows.forEach(row => totals.set(String(row.return_of_id), (totals.get(String(row.return_of_id)) || 0) - (Number(row.qty) || 0)));
        }
        return totals;
      },
      async createReturn(saleId, qty, date, reason) {
        return must(await sb.rpc("create_sales_return", {
          p_sale_id: saleId, p_qty: qty, p_return_date: date, p_reason: reason
        }));
      },
      async exists(accNo) {
        const { count, error } = await sb.from("sales").select("id", { count: "exact", head: true }).eq("account_no", String(accNo).trim());
        if (error) throw new Error(error.message); return count > 0;
      },
      async remove(accNo) { must(await sb.rpc("delete_sale", { p_acc: accNo })); },
      async updateLegacyAdvance(accNo, amount) {
        return must(await sb.rpc("update_legacy_sale_advance", {
          p_account_no: String(accNo).trim(), p_amount: amount
        }));
      },
      async markLegacyAdvanceInReceipts(accNo) {
        return must(await sb.rpc("mark_legacy_advance_in_receipts", {
          p_account_no: String(accNo).trim()
        }));
      },
      nextInvoiceNo: async () => must(await sb.rpc("next_invoice_no")),
      /* One CAF = one sale. replace=true edits an existing sale (old rows + stock-out are replaced atomically). */
      async save(sale, items, replace = false) { return must(await sb.rpc("save_sale", { p_sale: sale, p_items: items, p_replace: replace })); }
    },

    /* ONE cash book: v_daybook merges receipts, sale advances, income, expenses, payments and transfers. */
    accounts: {
      TABLE: { receipts: "receipts", general_receipts: "general_receipts", expenses: "expenses", payments: "payments", contra: "contra" },
      HEADCOL: { receipts: "account_head", general_receipts: "account_head", expenses: "expense_head", payments: "payment_head", contra: "head" },
      entries: ({ from, to } = {}) => fetchAll("v_daybook", { order: "created_at", build: q => {
        if (from) q = q.gte("date", from);
        if (to) q = q.lte("date", to);
        return q.order("date", { ascending: true });
      } }),
      async partyEntries(headNames = []) {
        const categories = ["Account Receivable", "Account Payable"];
        const sources = ["general_receipts", "payments"];
        const queries = sources.flatMap(src => [
          ...categories.map(category =>
          fetchAll("v_daybook", {
            order: "date",
            build: q => q.eq("src", src).ilike("head", `${category}:%`).order("date", { ascending: true })
          })),
          ...(headNames.length ? [fetchAll("v_daybook", {
            order: "date",
            build: q => q.eq("src", src).in("head", headNames).order("date", { ascending: true })
          })] : [])
        ]);
        const rows = (await Promise.all(queries)).flat();
        return [...new Map(rows.map(row => [`${row.src}:${row.rid}`, row])).values()];
      },
      async opening(from) { return must(await sb.rpc("daybook_opening", { p_from: from })); },
      async create(v) { return must(await sb.rpc("create_voucher", { p: v })); },
      async deleteTransfer(voucherNo) { must(await sb.rpc("delete_transfer", { p_voucher: voucherNo })); },
      async update(src, id, f) {
        const t = this.TABLE[src]; if (!t) throw new Error("This entry cannot be edited here");
        const row = { date: f.date, pay_mode: f.account, account_title: f.party, amount: f.amount, remarks: f.remarks };
        if (f.account_no !== undefined) row.account_no = f.account_no;
        if (f.to_account !== undefined) row.to_account = f.to_account;
        if (f.voucher_no !== undefined) row.voucher_no = f.voucher_no;
        row[this.HEADCOL[src]] = f.head;
        const r = must(await sb.from(t).update(row).eq("id", id).select()); if (!r.length) throw new Error("Not saved: you do not have permission"); return r;
      },
      async remove(src, id) {
        const t = this.TABLE[src]; if (!t) throw new Error("This entry cannot be deleted here");
        const r = must(await sb.from(t).delete().eq("id", id).select("id")); if (!r.length) throw new Error("Not deleted: you do not have permission");
      }
    },

    reconciliationImports: {
      async list(fileKey) {
        return must(await sb.from("reconciliation_import_rows")
          .select("file_key,row_key,source_kind,source_table,source_id")
          .eq("file_key", fileKey));
      },
      async save(row) {
        return must(await sb.from("reconciliation_import_rows")
          .upsert(row, { onConflict: "file_key,row_key" })
          .select("file_key,row_key"));
      }
    },

    /* customer statement lines (09_ledger.sql), oldest first */
    ledger: async accNo => must(await sb.from("v_ledger_lines").select("*").eq("account_no", String(accNo).trim()).order("date").order("ord").order("ts")),
    balanceOf: async accNo => must(await sb.from("v_customer_balance").select("*").eq("account_no", String(accNo).trim()).maybeSingle()),

    /* installment plan of one CAF, or aging of all customers (08_installments.sql) */
    schedule: async accNo => must(await sb.from("v_installment_schedule").select("*").eq("account_no", String(accNo).trim()).order("due_month")),
    setFirstMonth: async (accNo, monthIso) => must(await sb.rpc("set_first_installment_month", { p_acc: String(accNo).trim(), p_month: monthIso })),
    firstMonthOf: async accNo => must(await sb.from("installment_start").select("first_month").eq("account_no", String(accNo).trim()).maybeSingle()),
    setSkips: async (accNo, months) => must(await sb.rpc("set_installment_skips", { p_acc: String(accNo).trim(), p_months: months })),
    saleDues: () => fetchAll("v_sale_dues", { order: "account_no" }),
    aging: () => fetchAll("v_customer_aging", { order: "account_no" }),

    /* bank statement lines for Reconciliation (12_bank.sql) */
    bank: {
      listAll: () => fetchAll("bank_statement", { order: "id" }),
      async add(rows) { return must(await sb.from("bank_statement").insert(rows).select()); },
      async upsertImported(row) {
        const previous = must(await sb.from("bank_statement")
          .select("id,account,date,amount,remarks,match_src,match_rid,match_parts")
          .eq("import_file_key", row.import_file_key)
          .eq("import_row_key", row.import_row_key)
          .maybeSingle());
        const changed = previous && (
          String(previous.account) !== String(row.account) ||
          String(previous.date) !== String(row.date) ||
          Number(previous.amount) !== Number(row.amount) ||
          String(previous.remarks || "") !== String(row.remarks || "")
        );
        const record = {
          ...row,
          match_src: changed ? null : previous && previous.match_src || null,
          match_rid: changed ? null : previous && previous.match_rid || null,
          match_parts: changed ? [] : previous && previous.match_parts || []
        };
        return must(await sb.from("bank_statement")
          .upsert(record, { onConflict: "import_file_key,import_row_key" })
          .select()
          .single());
      },
      async update(id, fields) {
        const r = must(await sb.from("bank_statement").update(fields).eq("id", id).select("id"));
        if (!r.length) throw new Error("Not updated: bank statement entry not found or you do not have permission");
        return r[0];
      },
      async remove(ids) { const r = must(await sb.from("bank_statement").delete().in("id", ids).select("id")); if (r.length !== ids.length) throw new Error("Not deleted: you do not have permission"); },
      async setMatch(id, src, rid) {
        const match_parts = src && rid != null ? [{ src, rid }] : [];
        const r = must(await sb.from("bank_statement").update({ match_src: src, match_rid: rid, match_parts }).eq("id", id).select("id"));
        if (!r.length) throw new Error("Not saved: you do not have permission");
      },
      async setMatchParts(id, parts) {
        const first = parts[0] || null;
        const r = must(await sb.from("bank_statement").update({
          match_src: first ? first.src : null,
          match_rid: first ? first.rid : null,
          match_parts: parts
        }).eq("id", id).select("id"));
        if (!r.length) throw new Error("Not saved: you do not have permission");
      },
      async clearMatches(src, rid) {
        return must(await sb.from("bank_statement")
          .update({ match_src: null, match_rid: null })
          .eq("match_src", src)
          .eq("match_rid", rid));
      }
    },

    stock: {
      /* every stock movement up to a date (oldest first). Used by the Stock Ledger page. */
      ledger: ({ to } = {}) => fetchAll("stock_ledger", { order: "transaction_id", build: q => { if (to) q = q.lte("date", to); return q.order("date", { ascending: true }).order("created_date", { ascending: true }); } }),
      balance: () => fetchAll("v_stock_balance", { order: "product_id" })
    },

    async monthly(n = 6) { return must(await sb.from("v_monthly_summary").select("*").order("m", { ascending: false }).limit(n)); },
    async kpis() { return must(await sb.from("v_dashboard_kpis").select("*").single()); },

    vouchers: {
      async save(type, rows) {
        const t = VOUCHER_TABLE[type]; if (!t) throw new Error("Unknown voucher type: " + type);
        return must(await sb.from(t).insert(rows).select());
      },
      list: (type, date) => fetchAll(VOUCHER_TABLE[type], { order: "id", build: q => date ? q.eq("date", date) : q })
    },

    /* One-click full backup (Free plan has no automatic backups). Downloads one CSV per table. */
    async backupAll(onProgress) {
      for (const [t, key] of Object.entries(BACKUP_TABLES)) {
        onProgress && onProgress(t);
        ERP.ui.downloadCSV(`${t}_${ERP.ui.today()}.csv`, await fetchAll(t, { order: key }));
      }
    }
  };
})();
