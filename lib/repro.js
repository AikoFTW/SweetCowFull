// Breeding cycle of one cow: status, and the dates that follow from the last insemination and calving.
function buildPregnancyInfo(cow, settings, insems){
    const now = new Date();
    // Date helpers to compute day deltas without time-of-day/DST drift
    const DAY_MS = 24*60*60*1000;
    const toUTCYMD = (d)=> Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    const daysBetween = (futureOrPastDate, refDate)=> Math.round((toUTCYMD(futureOrPastDate) - toUTCYMD(refDate))/DAY_MS);
    const gestationDays = settings?.gestationDays ?? 283;
    const dryOffDays = settings?.dryOffAfterSuccessfulInsemDays ?? 220;
    const changeFeedDays = settings?.changeFeedAfterSuccessfulInsemDays ?? 260;
    const postpartumStartDays = settings?.postpartumInseminationStartDays ?? 60;
    const retryIntervalDays = settings?.inseminationIntervalDays ?? 90; // window until recommended retry
    const allRecords = insems.filter(r => String(r.cowId) === String(cow._id)).sort((a,b)=> new Date(b.date) - new Date(a.date));
    const latest = allRecords[0] || null;
    let status = 'Open';
    let conceptionDate = null;
    let estCalving = null;
    let dryOffDate = null;
    let changeFeedDate = null;
    let retryWindowEnd = null;
    let nextInseminationEarliest = null; // declare early so failure branch can assign
    let daysUntilRetryWindowEnd = null;
    let daysUntilCalving = null;
    let daysUntilDryOff = null;
    let daysUntilChangeFeed = null;
    let daysUntilLatestInsemination = null; // signed: negative = days since, positive = days until
    let daysUntilLastCalving = null; // signed
    let daysUntilConception = null; // signed
    const lastCalving = cow.lastCalving ? new Date(cow.lastCalving) : null;
    if (latest){
        const latestDate = new Date(latest.date);
        if (latest.confirmedPregnant){
            status = 'Pregnant';
            conceptionDate = latestDate;
            estCalving = new Date(latestDate); estCalving.setDate(estCalving.getDate() + gestationDays);
            dryOffDate = new Date(latestDate); dryOffDate.setDate(dryOffDate.getDate() + dryOffDays);
            changeFeedDate = new Date(latestDate); changeFeedDate.setDate(changeFeedDate.getDate() + changeFeedDays);
            daysUntilCalving = daysBetween(estCalving, now);
            daysUntilDryOff = daysBetween(dryOffDate, now);
            daysUntilChangeFeed = daysBetween(changeFeedDate, now);
            daysUntilConception = daysBetween(conceptionDate, now);
        } else if (latest.failed) {
            // Failed attempt: cycle re-opens, earliest next attempt after retry window end
            status = 'Open';
            const retryBase = new Date(latestDate);
            retryBase.setDate(retryBase.getDate() + retryIntervalDays);
            nextInseminationEarliest = retryBase;
            daysUntilLatestInsemination = daysBetween(latestDate, now);
        } else {
            status = 'Pending';
            // retry window end = latest + retryMonths months
            retryWindowEnd = new Date(latestDate);
            retryWindowEnd.setDate(retryWindowEnd.getDate() + retryIntervalDays);
            daysUntilRetryWindowEnd = daysBetween(retryWindowEnd, now);
            daysUntilLatestInsemination = daysBetween(latestDate, now);
        }
        // If a calving was recorded after conception (pregnancy completed), reopen.
        if (status === 'Pregnant' && lastCalving && conceptionDate && lastCalving > conceptionDate){
            status = 'Open';
            conceptionDate = null;
            estCalving = null;
            dryOffDate = null;
            changeFeedDate = null;
            daysUntilCalving = null;
        }
    }
    // Next insemination earliest based on last calving when open (merge with failure retry constraint if present)
    if (lastCalving){
        const postpartumEarliest = new Date(lastCalving);
        postpartumEarliest.setDate(postpartumEarliest.getDate() + postpartumStartDays);
        if (nextInseminationEarliest){
            // take later of existing earliest and postpartum earliest
            if (postpartumEarliest > nextInseminationEarliest) nextInseminationEarliest = postpartumEarliest;
        } else {
            nextInseminationEarliest = postpartumEarliest;
        }
    }
    const canAddInseminationNow = status === 'Open' && (!nextInseminationEarliest || now >= nextInseminationEarliest);
    const canRetryNow = status === 'Pending' && retryWindowEnd && now >= retryWindowEnd;
    const daysUntilNextInseminationEarliest = nextInseminationEarliest ? daysBetween(nextInseminationEarliest, now) : null;
    if (cow.lastCalving){ const lc=new Date(cow.lastCalving); daysUntilLastCalving = daysBetween(lc, now); }
    if (latest){ daysUntilLatestInsemination = daysBetween(new Date(latest.date), now); }
    const canConfirmNow = status === 'Pending' && retryWindowEnd && now >= retryWindowEnd;
    return {
        status,
        conceptionDate,
        estCalving,
        dryOffDate,
        changeFeedDate,
        retryWindowEnd,
        nextInseminationEarliest,
        canAddInseminationNow,
        canRetryNow,
        canConfirmNow,
        gestationDays,
        latest,
        allRecordsCount: allRecords.length,
        daysUntilRetryWindowEnd,
        daysUntilCalving,
        daysUntilDryOff,
        daysUntilChangeFeed,
        daysUntilLatestInsemination,
        daysUntilLastCalving,
        daysUntilConception,
        daysUntilNextInseminationEarliest,
    };
}

module.exports = { buildPregnancyInfo };
