package floorplan

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"math"
	"strings"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5/pgxpool"
)

const MaxBody = 10 * 1024 * 1024

var (
	ErrInvalid  = errors.New("Проверьте количество этажей, размеры, зоны, стены, проёмы и подложки.")
	ErrConflict = errors.New("План уже изменили. Отмените редактирование и откройте актуальную версию.")
)

type Plan struct {
	Revision int64   `json:"revision"`
	Floors   []Floor `json:"floors"`
}

type Floor struct {
	Width     float64     `json:"width"`
	Length    float64     `json:"length"`
	Rooms     []Room      `json:"rooms"`
	Outline   [][]float64 `json:"outline,omitempty"`
	Walls     []Wall      `json:"walls,omitempty"`
	Openings  []Opening   `json:"openings,omitempty"`
	Reference *Reference  `json:"reference,omitempty"`
}

type Room struct {
	Name   string      `json:"name"`
	Type   string      `json:"type"`
	X      float64     `json:"x"`
	Y      float64     `json:"y"`
	Width  float64     `json:"width"`
	Length float64     `json:"length"`
	Points [][]float64 `json:"points,omitempty"`
}

type Wall struct {
	Start []float64 `json:"start"`
	End   []float64 `json:"end"`
	Side  int       `json:"side"`
}

type Opening struct {
	Type  string  `json:"type"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	Width float64 `json:"width"`
}

type Reference struct {
	Image   string  `json:"image"`
	Opacity float64 `json:"opacity"`
}

func Load(ctx context.Context, db *pgxpool.Pool, actor access.Account, branchID int64) (Plan, error) {
	var plan Plan
	err := db.QueryRow(ctx, `
		SELECT COALESCE(p.revision,0),COALESCE(p.floors,'[]'::jsonb)
		FROM branches b LEFT JOIN branch_plans p ON p.branch_id=b.id
		WHERE `+inventory.Scope+` AND b.id=$3
	`, actor.RegionID, actor.BranchID, branchID).Scan(&plan.Revision, &plan.Floors)
	return plan, err
}

func Save(ctx context.Context, db *pgxpool.Pool, actor access.Account, branchID int64, plan Plan) (Plan, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return Plan{}, err
	}
	defer tx.Rollback(ctx)
	var floorCount int
	err = tx.QueryRow(ctx, `
		SELECT b.floors FROM branches b WHERE `+inventory.Scope+` AND b.id=$3 FOR UPDATE
	`, actor.RegionID, actor.BranchID, branchID).Scan(&floorCount)
	if err != nil {
		return Plan{}, err
	}
	if !validPlan(plan, floorCount) {
		return Plan{}, ErrInvalid
	}
	var revision int64
	err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT revision FROM branch_plans WHERE branch_id=$1),0)`, branchID).Scan(&revision)
	if err != nil {
		return Plan{}, err
	}
	if plan.Revision != revision {
		return Plan{}, ErrConflict
	}
	payload, err := json.Marshal(plan.Floors)
	if err != nil {
		return Plan{}, err
	}
	plan.Revision++
	_, err = tx.Exec(ctx, `
		INSERT INTO branch_plans(branch_id,revision,floors,updated_by) VALUES ($1,$2,$3,$4)
		ON CONFLICT(branch_id) DO UPDATE SET revision=excluded.revision,floors=excluded.floors,
			updated_by=excluded.updated_by,updated_at=now()
	`, branchID, plan.Revision, payload, actor.Login)
	if err != nil {
		return Plan{}, err
	}
	return plan, tx.Commit(ctx)
}

func validPlan(plan Plan, floorCount int) bool {
	if plan.Revision < 0 || plan.Floors == nil || len(plan.Floors) > 24 || (len(plan.Floors) > 0 && len(plan.Floors) != floorCount) {
		return false
	}
	for _, floor := range plan.Floors {
		if !validDimension(floor.Width) || !validDimension(floor.Length) || floor.Rooms == nil ||
			len(floor.Rooms) > 50 || len(floor.Walls) > 100 || len(floor.Openings) > 100 || !validPolygon(floor.Outline, 64) {
			return false
		}
		for _, room := range floor.Rooms {
			if !validRoom(room, floor) {
				return false
			}
		}
		for _, wall := range floor.Walls {
			if wall.Side < -1 || wall.Side > 1 ||
				!boundedPoint(wall.Start, floor.Width, floor.Length) || !boundedPoint(wall.End, floor.Width, floor.Length) ||
				math.Hypot(wall.End[0]-wall.Start[0], wall.End[1]-wall.Start[1]) < .1-1e-8 {
				return false
			}
		}
		for _, opening := range floor.Openings {
			if (opening.Type != "door" && opening.Type != "window") || !validDimension(opening.Width) ||
				!between(opening.X, 0, floor.Width) || !between(opening.Y, 0, floor.Length) {
				return false
			}
		}
		if floor.Reference != nil && !validReference(*floor.Reference) {
			return false
		}
	}
	return true
}

func validRoom(room Room, floor Floor) bool {
	switch room.Type {
	case "public", "entry", "service", "passage", "stock", "staff":
	default:
		return false
	}
	return strings.TrimSpace(room.Name) != "" && utf8.RuneCountInString(room.Name) <= 80 &&
		validDimension(room.Width) && validDimension(room.Length) &&
		between(room.X, 0, floor.Width-room.Width+1e-8) && between(room.Y, 0, floor.Length-room.Length+1e-8) &&
		validPolygon(room.Points, 32)
}

func validPolygon(points [][]float64, max int) bool {
	if points == nil {
		return true
	}
	if len(points) < 3 || len(points) > max {
		return false
	}
	for _, point := range points {
		if !boundedPoint(point, 1, 1) {
			return false
		}
	}
	return true
}

func boundedPoint(point []float64, width, length float64) bool {
	return len(point) == 2 && between(point[0], -1e-8, width+1e-8) && between(point[1], -1e-8, length+1e-8)
}

func validDimension(value float64) bool {
	return between(value, .1, 1000)
}

func between(value, min, max float64) bool {
	return value >= min && value <= max
}

func validReference(reference Reference) bool {
	data, ok := strings.CutPrefix(reference.Image, "data:image/jpeg;base64,")
	if !ok || len(reference.Image) > 360000 || !between(reference.Opacity, .1, 1) {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(data)
	if err != nil {
		return false
	}
	info, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	return err == nil && info.Width > 0 && info.Height > 0 && info.Width <= 1500 && info.Height <= 1500
}
