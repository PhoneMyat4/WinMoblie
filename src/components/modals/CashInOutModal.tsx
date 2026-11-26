import React, { useState } from 'react';
import { X, ArrowDownRight, ArrowUpRight, Check, AlertTriangle, Lock } from 'lucide-react';
import { ShopSettings } from '../../types';
import { formatCurrency } from '../../utils/formatters';

interface CashInOutModalProps {
  type: 'in' | 'out';
  settings: ShopSettings;
  expectedInDrawer?: number;
  drawerStatus?: 'open' | 'closed';
  onClose: () => void;
  onSubmit: (reason: string, amount: number) => void;
}

export const CashInOutModal: React.FC<CashInOutModalProps> = ({
  type,
  settings,
  expectedInDrawer,
  drawerStatus = 'open',
  onClose,
  onSubmit,
}) => {
  const [reason, setReason] = useState<string>('');
  const [amount, setAmount] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const isClosed = drawerStatus === 'closed';
  const exceedsExpected =
    type === 'out' &&
    typeof expectedInDrawer === 'number' &&
    amount > Math.max(0, expectedInDrawer);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (isClosed) {
      setError('This register shift is closed. Please open a new shift in Cash Drawer Manager before recording cash vouchers.');
      return;
    }

    if (!reason.trim() || amount <= 0) {
      setError('Please enter a valid voucher description and amount greater than 0.');
      return;
    }

    if (exceedsExpected && typeof expectedInDrawer === 'number') {
      setError(
        `Cash Out (${formatCurrency(amount, settings.currencySymbol)}) exceeds expected drawer cash (${formatCurrency(Math.max(0, expectedInDrawer), settings.currencySymbol)}).`
      );
      return;
    }

    onSubmit(reason.trim(), amount);
  };

  return (
    <div id="cash-in-out-modal-overlay" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
        
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
          <div className="flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
              type === 'in' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
            }`}>
              {type === 'in' ? <ArrowDownRight className="w-6 h-6" /> : <ArrowUpRight className="w-6 h-6" />}
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">
                {type === 'in' ? 'Record Cash In (Deposit / Float)' : 'Record Cash Out (Expense / Payout)'}
              </h3>
              <p className="text-xs text-slate-500">
                {typeof expectedInDrawer === 'number'
                  ? `Current Expected Drawer: ${formatCurrency(expectedInDrawer, settings.currencySymbol)}`
                  : 'Updates current active cash drawer float'}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-2 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {isClosed && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs font-semibold text-rose-800 flex items-start gap-2">
              <Lock className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>
                The active cash drawer shift is currently <strong>CLOSED</strong>. Open a new shift in Cash Drawer before posting cash vouchers.
              </span>
            </div>
          )}

          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs font-semibold text-rose-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Amount ({settings.currencySymbol}) *
            </label>
            <div className="relative">
              <span className="absolute left-3 top-2.5 text-slate-400 font-bold text-xs">{settings.currencySymbol}</span>
              <input
                type="number"
                min="1"
                step="1"
                required
                disabled={isClosed}
                placeholder="0"
                value={amount === 0 ? '' : amount}
                onFocus={(e) => e.target.select()}
                onClick={(e) => e.currentTarget.select()}
                onChange={(e) => {
                  setAmount(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0);
                  setError(null);
                }}
                className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg text-lg font-bold text-slate-900 font-mono focus:ring-2 focus:ring-slate-900 disabled:bg-slate-100"
              />
            </div>
            {exceedsExpected && typeof expectedInDrawer === 'number' && (
              <p className="text-[11px] font-bold text-rose-600 mt-1 flex items-center gap-1">
                <AlertTriangle className="w-3.5 h-3.5" />
                Exceeds available drawer cash ({formatCurrency(Math.max(0, expectedInDrawer), settings.currencySymbol)}).
              </p>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Reason / Voucher Description *
            </label>
            <input
              type="text"
              required
              disabled={isClosed}
              placeholder={type === 'in' ? 'e.g. Added small bills from vault' : 'e.g. Courier shipping fee, Shop electricity bill, Water'}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setError(null);
              }}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-900 focus:ring-2 focus:ring-slate-900 disabled:bg-slate-100"
            />
          </div>

          {/* Preset Reasons */}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {(type === 'in'
              ? ['Cash Float Top-up', 'Owner Deposit', 'Cash Change In']
              : ['Shop Utilities & Tea', 'Vendor Courier Fee', 'Cleaning & Supplies', 'Emergency Cash Handover']
            ).map((preset, idx) => (
              <button
                key={idx}
                type="button"
                disabled={isClosed}
                onClick={() => {
                  setReason(preset);
                  setError(null);
                }}
                className="text-[11px] px-2.5 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-700 rounded-md transition-colors cursor-pointer"
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="pt-4 border-t border-slate-200 flex items-center justify-between">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-xl cursor-pointer"
            >
              Cancel
            </button>

            <button
              type="submit"
              disabled={isClosed || exceedsExpected || amount <= 0 || !reason.trim()}
              className={`inline-flex items-center gap-2 px-5 py-2 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs rounded-xl shadow-md transition-all cursor-pointer ${
                type === 'in' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              <Check className="w-4 h-4" />
              Save Cash Voucher
            </button>
          </div>
        </form>

      </div>
    </div>
  );
};
