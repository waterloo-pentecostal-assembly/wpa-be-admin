import React, { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { deletePublishedSeries, getSeriesDeletePreview } from '../api/seriesBuilderApi';
import { Dialog } from './ui';

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * Deletes a published series: from the app, with its drafts, its discussion,
 * and everyone's completions and saved verses (see src/services/seriesDeletion.js).
 * Shows what will go first, and needs the series title typed to confirm.
 * The active series can't be deleted.
 *
 * @param {{ seriesId: string, title?: string, onClose: () => void, onDeleted: (result: object) => void }} props
 */
export default function DeleteSeriesDialog({ seriesId, title = '', onClose, onDeleted }) {
    const [plan, setPlan] = useState(null);
    const [error, setError] = useState(null);
    const [typed, setTyped] = useState('');
    const [deleting, setDeleting] = useState(false);

    useEffect(() => {
        let ignore = false;
        getSeriesDeletePreview(seriesId)
            .then((p) => !ignore && setPlan(p))
            .catch((e) => !ignore && setError(e.message));
        return () => { ignore = true; };
    }, [seriesId]);

    const name = plan?.title || title || 'Untitled series';
    // Once the series document is gone (an earlier delete stopped part way), confirm with its ID.
    const expected = plan ? (plan.exists ? plan.title.trim() : plan.seriesId) : null;
    const confirmed = expected !== null && typed.trim() === expected;
    const env = plan?.env;

    const remove = async () => {
        setDeleting(true);
        setError(null);
        try {
            onDeleted(await deletePublishedSeries(seriesId, typed));
        } catch (e) {
            setError(e.message);
            setDeleting(false);
        }
    };

    const close = deleting ? () => {} : onClose;
    const c = plan?.counts;
    return (
        <Dialog
            title={`Delete “${name}”?`}
            eyebrow={env ? `Series in ${env}` : 'Delete series'}
            onClose={close}
            width="max-w-lg"
            footer={(
                <>
                    <button className="btn btn-ghost" onClick={close} disabled={deleting}>{plan?.blocked ? 'Close' : 'Cancel'}</button>
                    {plan && !plan.blocked && (
                        <button className="btn btn-danger" onClick={remove} disabled={!confirmed || deleting}>
                            {deleting ? <><Loader2 size={16} className="animate-spin" /> Deleting…</> : <><Trash2 size={16} /> Delete series</>}
                        </button>
                    )}
                </>
            )}
        >
            {!plan && !error && <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 size={15} className="animate-spin" /> Checking what will be deleted…</p>}
            {error && <div className="alert alert-error mb-3">{error}</div>}
            {plan?.blocked && (
                <div className="alert border-amber-200 bg-amber-50 text-amber-800">
                    <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                    <span>{plan.blocked}</span>
                </div>
            )}
            {plan && !plan.blocked && (
                <>
                    <div className="alert alert-error mb-4">
                        <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                        <span>
                            This permanently deletes the series from the app{env === 'prod' ? <strong> for everyone in prod</strong> : env ? ` in ${env}` : ''}, together with its draft and everything users made in it. It can’t be undone.
                        </span>
                    </div>
                    <ul className="mb-4 space-y-1.5 text-sm text-gray-700">
                        <li>{plan.exists ? <>The series and its {plural(c.days, 'day entry', 'day entries')}</> : <>The rest of a series that was already partly deleted ({plural(c.days, 'day entry', 'day entries')})</>}</li>
                        <li>{plural(plan.draftIds.length, 'draft')} in the builder</li>
                        <li>Its discussion: {plural(c.threads, 'thread')}, {plural(c.comments, 'comment')}</li>
                        <li>{plural(c.completions, 'completion')}: users’ progress and answers</li>
                        <li>{plural(c.savedVerses, 'saved verse')} and their notes</li>
                    </ul>
                    <p className="mb-4 text-xs text-gray-500">Files in Storage (the cover image, audio, image answers) aren’t deleted.</p>
                    <label className="block text-sm text-gray-700">
                        Type <strong className="select-all font-semibold text-ink">{expected}</strong> to confirm
                        <input
                            className="input mt-1.5"
                            value={typed}
                            onChange={(e) => setTyped(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && confirmed && !deleting && remove()}
                            disabled={deleting}
                            autoFocus
                            spellCheck={false}
                            autoComplete="off"
                        />
                    </label>
                </>
            )}
        </Dialog>
    );
}
