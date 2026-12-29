import { supabase } from './supabase';
import type { ActivityLog } from '../types';

export const logActivity = async (
    workerId: string,
    eventType: ActivityLog['event_type'],
    description: string,
    details?: string,
    taskId?: string,
    timestamp?: string,
    // Who actually clicked the button — a manager/admin (from Control Matrix) or the worker
    // themselves (from Worker Portal). Lets the Control Table MO audit trail show a real name
    // instead of a guess. Omitted for system-triggered events (auto break-pause, auto clockout).
    performedById?: string,
    performedByName?: string
) => {
    try {
        const { error } = await (supabase.from('activity_logs') as any).insert({
            worker_id: workerId,
            event_type: eventType,
            description,
            details,
            related_task_id: taskId,
            timestamp: timestamp || new Date().toISOString(),
            performed_by: performedById || null,
            performed_by_name: performedByName || null
        });
        if (error) throw error;
    } catch (err) {
        console.error('Failed to log activity:', err);
        // Best effort - don't crash app if logging fails, but maybe alert?
    }
};

// Closes a worker's currently-open break (if any) before they get clocked out — by any path:
// self-service portal, admin/manager action, or the system's own auto-clockout. Without this, a
// worker clocked out while still "on break" leaves an unclosed break_start behind. The pairing
// logic in buildShiftsForWorker/buildBreaksForWorker then attaches the NEXT break_end it sees —
// which could be days later, for an unrelated break entirely — to that orphaned start, producing
// a break duration spanning that whole gap and corrupting every day's numbers in between (this
// happened for real: see the Felipe Acevedo incident this fixes the root cause of).
export const endOpenBreakIfOnBreak = async (workerId: string, asOf?: Date) => {
    try {
        const { data: user } = await (supabase.from('users') as any).select('availability').eq('id', workerId).single();
        if (user?.availability === 'break') {
            await logActivity(
                workerId,
                'break_end',
                'Break ended automatically (worker clocked out)',
                undefined,
                undefined,
                asOf ? asOf.toISOString() : undefined
            );
        }
    } catch (err) {
        console.error('Failed to close open break on clock-out:', err);
    }
};

// Re-derives users.status / users.availability from the worker's actual clock & break history.
// Admin edits in the Control Table rewrite clock_in/clock_out/break logs directly, but the
// portal decides which buttons to show from the users row, not the logs. Without this resync,
// editing a shift while the worker was on break (closing the break, adding a clock-out) left
// the row as "present + break" — so next morning the worker saw "End Break" instead of
// "Clock In", and had to end a break that no longer existed and clock out/in again, scrambling
// the shift pairs (the Elkin / Felipe Acevedo incident). Logs dated in the future are ignored
// so a forward-dated clock-out doesn't clock a still-working worker out early.
export const deriveStatusFromLogs = (
    logs: { event_type: string; timestamp: string }[],
    nowMs: number = Date.now()
): { status: 'offline' | 'present'; availability: 'available' | 'break' } => {
    let lastIn = -Infinity, lastOut = -Infinity;
    for (const l of logs) {
        const t = new Date(l.timestamp).getTime();
        if (isNaN(t) || t > nowMs) continue;
        if (l.event_type === 'clock_in' && t > lastIn) lastIn = t;
        if (l.event_type === 'clock_out' && t > lastOut) lastOut = t;
    }
    if (lastIn === -Infinity || lastOut >= lastIn) return { status: 'offline', availability: 'available' };

    let lastBreakStart = -Infinity, lastBreakEnd = -Infinity;
    for (const l of logs) {
        const t = new Date(l.timestamp).getTime();
        if (isNaN(t) || t > nowMs || t < lastIn) continue;
        if (l.event_type === 'break_start' && t > lastBreakStart) lastBreakStart = t;
        if (l.event_type === 'break_end' && t > lastBreakEnd) lastBreakEnd = t;
    }
    return { status: 'present', availability: lastBreakStart > lastBreakEnd ? 'break' : 'available' };
};

export const syncUserStatusFromLogs = async (workerId: string) => {
    try {
        const { data: logs, error } = await (supabase.from('activity_logs') as any)
            .select('event_type, timestamp')
            .eq('worker_id', workerId)
            .in('event_type', ['clock_in', 'clock_out', 'break_start', 'break_end'])
            .lte('timestamp', new Date().toISOString())
            .order('timestamp', { ascending: false })
            .limit(200);
        if (error) throw error;

        const next = deriveStatusFromLogs(logs || []);
        const { data: current } = await (supabase.from('users') as any)
            .select('status, availability').eq('id', workerId).single();
        if (current && current.status === next.status && current.availability === next.availability) return;

        await (supabase.from('users') as any).update({
            status: next.status,
            availability: next.availability,
            last_status_change: new Date().toISOString()
        }).eq('id', workerId);
    } catch (err) {
        console.error('Failed to sync user status from logs:', err);
    }
};

export const updateUserStatus = async (
    workerId: string,
    status: 'offline' | 'present',
    availability: 'available' | 'break',
    // Optional override for "now", same purpose as performTaskAction's asOf — keeps
    // last_status_change consistent with a backdated clock-out instead of showing a later time
    // than the activity log / task records it's meant to correspond to.
    asOf?: Date
) => {
    try {
        const { error } = await (supabase.from('users') as any).update({
            status,
            availability,
            last_status_change: (asOf || new Date()).toISOString()
        }).eq('id', workerId);

        if (error) throw error;
    } catch (err) {
        console.error('Failed to update user status:', err);
    }
};
