package markets

import (
	"errors"
	"strconv"

	"chain"

	"gno.land/p/deloan/irm"
	"gno.land/p/deloan/market"
	"gno.land/p/nt/avl/v0"
	"gno.land/r/nt/grc20reg/v0"
)

// Two roles, deliberately unequal:
//
//   - The GUARDIAN acts instantly but can only make markets safer: freeze,
//     pause, and cancel queued changes. It cannot lift a freeze or pause and
//     cannot veto its own replacement or an ownership transfer, and the owner
//     can revoke it instantly, so a stolen guardian key can halt markets only
//     until the owner notices (internal review).
//   - The OWNER changes risk: new markets, parameters, oracle tolerances, fee
//     recipient, roles. Every owner action is queued publicly and executes no
//     sooner than Delay later, so users can see a change coming and leave.
//
// Neither role can withdraw user funds; no code path lets it.

const (
	MinDelay    int64 = 24 * 3600
	MaxDelay    int64 = 30 * 24 * 3600
	LaunchDelay int64 = 48 * 3600
	GracePeriod int64 = 14 * 24 * 3600 // a ready action expires after this
)

var (
	errNotOwner    = errors.New("markets: caller is not the owner")
	errNotGuardian = errors.New("markets: caller is not the guardian or owner")
	errNotPending  = errors.New("markets: caller is not the pending owner")
	errBadAddress  = errors.New("markets: invalid address")
	errNoAction    = errors.New("markets: no such queued action")
	errNotReady    = errors.New("markets: action is still inside its timelock")
	errExpired     = errors.New("markets: action expired; queue it again")
	errDelay       = errors.New("markets: delay outside [MinDelay, MaxDelay]")
	errNoVeto      = errors.New("markets: the guardian cannot cancel a guardian or owner change")
)

var (
	owner        address = initialAdmin
	guardian     address = initialAdmin
	pendingOwner address
	delay        int64 = LaunchDelay

	queue        = avl.NewTree() // padded id -> *action
	nextActionID uint64 = 1
)

type actionKind string

const (
	kindCreateMarket    actionKind = "CreateMarket"
	kindSetParams       actionKind = "SetParams"
	kindSetOracle       actionKind = "SetOracle"
	kindSetFeeRecipient actionKind = "SetFeeRecipient"
	kindSetGuardian     actionKind = "SetGuardian"
	kindTransferOwner   actionKind = "TransferOwnership"
	kindSetDelay        actionKind = "SetDelay"
)

type action struct {
	ID       uint64
	Kind     actionKind
	ETA      int64
	MarketID uint64

	// CreateMarket
	LoanToken, CollateralToken, PoolPath string
	// CreateMarket, SetParams
	Params market.Params
	// CreateMarket, SetOracle
	Window       uint32
	MaxDeviation int32
	// SetFeeRecipient, SetGuardian, TransferOwnership, CreateMarket (fee recipient)
	Addr address
	// SetDelay
	Delay int64

	Summary string
}

func caller(cur realm) address { return cur.Previous().Address() }

func assertOwner(cur realm) {
	if caller(cur) != owner {
		panic(errNotOwner)
	}
}

func assertGuardian(cur realm) {
	c := caller(cur)
	if c != guardian && c != owner {
		panic(errNotGuardian)
	}
}

func buildParams(maxLTV, lltv, bonus, closeFactor, reserveFactor uint64,
	supplyCap, borrowCap, collateralCap int64,
	irmBase, irmSlope1, irmSlope2, irmKink uint64,
) market.Params {
	p := market.Params{
		MaxLTV: maxLTV, LLTV: lltv, LiquidationBonus: bonus,
		CloseFactor: closeFactor, ReserveFactor: reserveFactor,
		SupplyCap: supplyCap, BorrowCap: borrowCap, CollateralCap: collateralCap,
		IRM: irm.Kinked{Base: irmBase, Slope1: irmSlope1, Slope2: irmSlope2, Kink: irmKink},
	}
	if err := p.Validate(); err != nil {
		panic(err)
	}
	return p
}

func enqueue(a *action) uint64 {
	a.ID = nextActionID
	nextActionID++
	a.ETA = now() + delay
	queue.Set(key(a.ID), a)
	chain.Emit("Queued", "id", key(a.ID), "kind", string(a.Kind), "eta", fmtInt(a.ETA), "summary", a.Summary)
	return a.ID
}

// ---- guardian: instant, safety-only ----

// Freeze stops new supply, borrowing and collateral deposits in a market.
// Exits and liquidations keep working.
func Freeze(cur realm, marketID uint64) {
	assertGuardian(cur)
	mustGet(marketID).M.Frozen = true
	chain.Emit("Freeze", "market", key(marketID), "frozen", "true")
}

// Unfreeze reverses Freeze. Owner only: the guardian can only make markets
// safer, never riskier.
func Unfreeze(cur realm, marketID uint64) {
	assertOwner(cur)
	mustGet(marketID).M.Frozen = false
	chain.Emit("Freeze", "market", key(marketID), "frozen", "false")
}

// Pause additionally stops withdrawals and liquidations. Repaying and adding
// collateral stay open. Interest keeps accruing.
func Pause(cur realm, marketID uint64) {
	assertGuardian(cur)
	mustGet(marketID).M.Paused = true
	chain.Emit("Pause", "market", key(marketID), "paused", "true")
}

// Unpause reverses Pause. Owner only, and instant: a pause blocks
// withdrawals, so making users wait out the timelock would hurt them.
func Unpause(cur realm, marketID uint64) {
	assertOwner(cur)
	mustGet(marketID).M.Paused = false
	chain.Emit("Pause", "market", key(marketID), "paused", "false")
}

// PauseAll pauses every market in one call.
func PauseAll(cur realm) {
	assertGuardian(cur)
	marketsByID.Iterate("", "", func(k string, v any) bool {
		v.(*entry).M.Paused = true
		chain.Emit("Pause", "market", k, "paused", "true")
		return false
	})
}

// Cancel drops a queued action. The guardian can veto the owner this way,
// except for guardian and owner changes, or a stolen guardian key could keep
// itself in place forever.
func Cancel(cur realm, actionID uint64) {
	assertGuardian(cur)
	v := queue.Get(key(actionID))
	if v == nil {
		panic(errNoAction)
	}
	if k := v.(*action).Kind; caller(cur) != owner && (k == kindSetGuardian || k == kindTransferOwner) {
		panic(errNoVeto)
	}
	queue.Remove(key(actionID))
	chain.Emit("Cancelled", "id", key(actionID))
}

// RevokeGuardian instantly makes the owner the guardian. It only removes
// power, so it needs no timelock; it is the remedy for a stolen guardian key.
func RevokeGuardian(cur realm) {
	assertOwner(cur)
	guardian = owner
	chain.Emit("GuardianRevoked", "guardian", owner.String())
}

// ---- owner: queued behind the timelock ----

// QueueCreateMarket proposes a new market. WAD fields use 1e18 = 100%;
// caps are in base units; feeRecipient receives the reserve factor as supply.
func QueueCreateMarket(cur realm,
	loanToken, collateralToken, poolPath string, window uint32, maxDeviation int32,
	maxLTV, lltv, bonus, closeFactor, reserveFactor uint64,
	supplyCap, borrowCap, collateralCap int64,
	irmBase, irmSlope1, irmSlope2, irmKink uint64,
	feeRecipient address,
) uint64 {
	assertOwner(cur)
	if loanToken == collateralToken {
		panic(errPoolTokens)
	}
	grc20reg.MustGet(loanToken)
	grc20reg.MustGet(collateralToken)
	newOracleConfig(poolPath, loanToken, collateralToken, window, maxDeviation) // validate now
	if !feeRecipient.IsValid() {
		panic(errBadAddress)
	}
	return enqueue(&action{
		Kind: kindCreateMarket, LoanToken: loanToken, CollateralToken: collateralToken,
		PoolPath: poolPath, Window: window, MaxDeviation: maxDeviation, Addr: feeRecipient,
		Params: buildParams(maxLTV, lltv, bonus, closeFactor, reserveFactor,
			supplyCap, borrowCap, collateralCap, irmBase, irmSlope1, irmSlope2, irmKink),
		Summary: "borrow " + loanToken + " against " + collateralToken,
	})
}

// QueueSetParams proposes new risk parameters for a market.
func QueueSetParams(cur realm, marketID uint64,
	maxLTV, lltv, bonus, closeFactor, reserveFactor uint64,
	supplyCap, borrowCap, collateralCap int64,
	irmBase, irmSlope1, irmSlope2, irmKink uint64,
) uint64 {
	assertOwner(cur)
	mustGet(marketID)
	return enqueue(&action{
		Kind: kindSetParams, MarketID: marketID,
		Params: buildParams(maxLTV, lltv, bonus, closeFactor, reserveFactor,
			supplyCap, borrowCap, collateralCap, irmBase, irmSlope1, irmSlope2, irmKink),
		Summary: "new risk parameters for market " + key(marketID),
	})
}

// QueueSetOracle proposes a new TWAP window and deviation tolerance, and
// optionally a new pool (poolPath "" keeps the current one). A new pool must
// pair the same two tokens; this is the remedy if GnoSwap migrates the pool.
func QueueSetOracle(cur realm, marketID uint64, poolPath string, window uint32, maxDeviation int32) uint64 {
	assertOwner(cur)
	e := mustGet(marketID)
	if poolPath == "" {
		c := e.Oracle
		c.setTolerances(window, maxDeviation) // validate now
	} else {
		newOracleConfig(poolPath, e.LoanToken, e.CollateralToken, window, maxDeviation)
	}
	return enqueue(&action{Kind: kindSetOracle, MarketID: marketID, PoolPath: poolPath,
		Window: window, MaxDeviation: maxDeviation,
		Summary: "oracle " + poolPath + " window " + strconv.FormatUint(uint64(window), 10) + "s for market " + key(marketID)})
}

// QueueSetFeeRecipient proposes a new fee recipient for a market.
func QueueSetFeeRecipient(cur realm, marketID uint64, recipient address) uint64 {
	assertOwner(cur)
	mustGet(marketID)
	if !recipient.IsValid() {
		panic(errBadAddress)
	}
	return enqueue(&action{Kind: kindSetFeeRecipient, MarketID: marketID, Addr: recipient,
		Summary: "fee recipient " + recipient.String() + " for market " + key(marketID)})
}

// QueueSetGuardian proposes a new guardian.
func QueueSetGuardian(cur realm, newGuardian address) uint64 {
	assertOwner(cur)
	if !newGuardian.IsValid() {
		panic(errBadAddress)
	}
	return enqueue(&action{Kind: kindSetGuardian, Addr: newGuardian, Summary: "guardian " + newGuardian.String()})
}

// QueueTransferOwnership proposes a new owner, who must then AcceptOwnership.
func QueueTransferOwnership(cur realm, newOwner address) uint64 {
	assertOwner(cur)
	if !newOwner.IsValid() {
		panic(errBadAddress)
	}
	return enqueue(&action{Kind: kindTransferOwner, Addr: newOwner, Summary: "owner " + newOwner.String()})
}

// QueueSetDelay proposes a new timelock delay (never below MinDelay).
func QueueSetDelay(cur realm, seconds int64) uint64 {
	assertOwner(cur)
	if seconds < MinDelay || seconds > MaxDelay {
		panic(errDelay)
	}
	return enqueue(&action{Kind: kindSetDelay, Delay: seconds, Summary: "delay " + fmtInt(seconds) + "s"})
}

// Execute applies a queued action once its timelock has passed.
func Execute(cur realm, actionID uint64) uint64 {
	assertOwner(cur)
	v := queue.Get(key(actionID))
	if v == nil {
		panic(errNoAction)
	}
	a := v.(*action)
	t := now()
	if t < a.ETA {
		panic(errNotReady)
	}
	if t > a.ETA+GracePeriod {
		panic(errExpired)
	}
	queue.Remove(key(actionID))

	var created uint64
	switch a.Kind {
	case kindCreateMarket:
		created = nextID
		nextID++
		marketsByID.Set(key(created), &entry{
			ID: created, LoanToken: a.LoanToken, CollateralToken: a.CollateralToken,
			Oracle: newOracleConfig(a.PoolPath, a.LoanToken, a.CollateralToken, a.Window, a.MaxDeviation),
			M:      market.New(a.Params, a.Addr, t),
		})
	case kindSetParams:
		m := mustGet(a.MarketID).M
		m.Accrue(t) // interest up to now is charged at the old rates
		m.Params = a.Params
	case kindSetOracle:
		e := mustGet(a.MarketID)
		if a.PoolPath == "" {
			e.Oracle.setTolerances(a.Window, a.MaxDeviation)
		} else {
			e.Oracle = newOracleConfig(a.PoolPath, e.LoanToken, e.CollateralToken, a.Window, a.MaxDeviation)
		}
	case kindSetFeeRecipient:
		m := mustGet(a.MarketID).M
		m.Accrue(t) // fees earned so far go to the old recipient
		m.FeeRecipient = a.Addr
	case kindSetGuardian:
		guardian = a.Addr
	case kindTransferOwner:
		pendingOwner = a.Addr
	case kindSetDelay:
		delay = a.Delay
	}
	chain.Emit("Executed", "id", key(actionID), "kind", string(a.Kind), "market", key(created+a.MarketID))
	return created
}

// AcceptOwnership completes a queued ownership transfer.
func AcceptOwnership(cur realm) {
	if pendingOwner == "" || caller(cur) != pendingOwner {
		panic(errNotPending)
	}
	// If the old owner also held the guardian role (the launch shape), it
	// moves too: a key being retired, possibly because it leaked, must not
	// keep the power to pause (third pass #3). A separate guardian stays.
	if guardian == owner {
		guardian = pendingOwner
		chain.Emit("GuardianRevoked", "guardian", guardian.String())
	}
	owner, pendingOwner = pendingOwner, ""
	chain.Emit("OwnershipTransferred", "owner", owner.String())
}

// Owner, Guardian and Delay expose the admin state.
func Owner() address    { return owner }
func Guardian() address { return guardian }
func Delay() int64      { return delay }
