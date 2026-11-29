package access

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/mail"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/bcrypt"
)

var (
	ErrProfile       = errors.New("Проверьте сведения, формат контактов и настройки.")
	ErrAccount       = errors.New("Проверьте логин, имя, пароль и область доступа.")
	ErrAccountExists = errors.New("Такой логин уже существует.")
	loginPattern     = regexp.MustCompile(`^[a-z][a-z0-9_.-]{2,39}$`)
)

type Profile struct {
	FullName string   `json:"fullName"`
	Nickname string   `json:"nickname"`
	Position string   `json:"position"`
	Birthday string   `json:"birthday"`
	Email    string   `json:"email"`
	Social   []string `json:"social"`
	Photo    string   `json:"photo"`
}

type Preferences struct {
	Font      string `json:"font"`
	Size      string `json:"size"`
	Theme     string `json:"theme"`
	Work      bool   `json:"work"`
	Anomalies bool   `json:"anomalies"`
}

type Details struct {
	Profile     Profile     `json:"profile"`
	Preferences Preferences `json:"preferences"`
}

func (s *Service) Details(ctx context.Context, a Account) (Details, error) {
	d := Details{Profile: Profile{FullName: a.Name, Social: []string{}},
		Preferences: Preferences{Font: "system", Size: "normal", Theme: "light", Work: true, Anomalies: true}}
	var details, preferences []byte
	err := s.DB.QueryRow(ctx, `SELECT details,preferences FROM account_profiles WHERE login=$1`, a.Login).Scan(&details, &preferences)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, nil
	}
	if err != nil {
		return d, err
	}
	if err = json.Unmarshal(details, &d.Profile); err != nil {
		return d, err
	}
	err = json.Unmarshal(preferences, &d.Preferences)
	return d, err
}

func (s *Service) SaveProfile(ctx context.Context, a Account, p Profile) error {
	p.FullName = strings.TrimSpace(p.FullName)
	if p.FullName == "" || utf8.RuneCountInString(p.FullName) > 120 || utf8.RuneCountInString(p.Nickname) > 60 ||
		utf8.RuneCountInString(p.Position) > 120 || len(p.Email) > 254 || len(p.Social) > 5 {
		return ErrProfile
	}
	if p.Birthday != "" {
		birth, err := time.Parse(time.DateOnly, p.Birthday)
		if err != nil || birth.Year() < 1900 || p.Birthday > time.Now().Format(time.DateOnly) {
			return ErrProfile
		}
	}
	if p.Email != "" {
		m, err := mail.ParseAddress(p.Email)
		if err != nil || m.Address != p.Email {
			return ErrProfile
		}
	}
	for _, link := range p.Social {
		u, err := url.Parse(link)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || len(link) > 250 {
			return ErrProfile
		}
	}
	if p.Photo != "" {
		raw, ok := strings.CutPrefix(p.Photo, "data:image/jpeg;base64,")
		if !ok || len(raw) > 360_000 {
			return ErrProfile
		}
		image, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(image) < 3 || image[0] != 255 || image[1] != 216 || image[2] != 255 {
			return ErrProfile
		}
	}
	_, err := s.DB.Exec(ctx, `INSERT INTO account_profiles(login,details) VALUES($1,$2)
		ON CONFLICT(login) DO UPDATE SET details=excluded.details`, a.Login, p)
	return err
}

func (s *Service) SavePreferences(ctx context.Context, a Account, p Preferences) error {
	switch p.Font {
	case "system", "arial", "serif", "mono":
	default:
		return ErrProfile
	}
	switch p.Size {
	case "small", "normal", "large":
	default:
		return ErrProfile
	}
	if p.Theme != "light" && p.Theme != "dark" {
		return ErrProfile
	}
	_, err := s.DB.Exec(ctx, `INSERT INTO account_profiles(login,preferences) VALUES($1,$2)
		ON CONFLICT(login) DO UPDATE SET preferences=excluded.preferences`, a.Login, p)
	return err
}

type NewAccount struct {
	Login    string `json:"login"`
	Name     string `json:"name"`
	Password string `json:"password"`
	Role     string `json:"role"`
	BranchID *int64 `json:"branchId"`
	RegionID *int64 `json:"regionId"`
}

func (s *Service) AddAccount(ctx context.Context, in NewAccount) error {
	in.Name = strings.TrimSpace(in.Name)
	if !loginPattern.MatchString(in.Login) || in.Name == "" || utf8.RuneCountInString(in.Name) > 120 ||
		len(in.Password) < 12 || len(in.Password) > 72 ||
		(in.Role == "regional") != (in.RegionID != nil) || (in.Role == "employee") != (in.BranchID != nil) {
		return ErrAccount
	}
	switch in.Role {
	case "admin", "director", "operations", "employee", "regional":
	default:
		return ErrAccount
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(in.Password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO accounts(login,name,role,password_hash,region_id,branch_id)
		VALUES($1,$2,$3,$4,$5,$6)`, in.Login, in.Name, in.Role, hash, in.RegionID, in.BranchID)
	var sql *pgconn.PgError
	if errors.As(err, &sql) {
		switch sql.Code {
		case "23505":
			return ErrAccountExists
		case "23503":
			return ErrAccount
		}
	}
	return err
}

func (s *Service) SetupNeeded(ctx context.Context) (bool, error) {
	var empty bool
	err := s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM accounts)`).Scan(&empty)
	return empty, err
}

func (s *Service) FirstAdmin(ctx context.Context, in NewAccount) error {
	in.Name = strings.TrimSpace(in.Name)
	if !loginPattern.MatchString(in.Login) || in.Name == "" || utf8.RuneCountInString(in.Name) > 120 ||
		len(in.Password) < 12 || len(in.Password) > 72 {
		return ErrAccount
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(in.Password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(61296003)`); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO accounts(login,name,role,password_hash)
		SELECT $1,$2,'admin',$3 WHERE NOT EXISTS(SELECT 1 FROM accounts)`, in.Login, in.Name, hash)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrAccountExists
	}
	return tx.Commit(ctx)
}

func (s *Service) DemoRegistration(ctx context.Context, in NewAccount) error {
	var branch int64
	if err := s.DB.QueryRow(ctx, `SELECT id FROM branches WHERE code='OPS-001'`).Scan(&branch); err != nil {
		return err
	}
	in.Role, in.BranchID, in.RegionID = "employee", &branch, nil
	return s.AddAccount(ctx, in)
}

func (s *Service) ChangePassword(ctx context.Context, a Account, current, password string) error {
	if len(current) > 72 || len(password) < 12 || len(password) > 72 || current == password {
		return ErrAccount
	}
	replacement, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var hash []byte
	if err := tx.QueryRow(ctx, `SELECT password_hash FROM accounts WHERE login=$1 FOR UPDATE`, a.Login).Scan(&hash); err != nil {
		return err
	}
	if bcrypt.CompareHashAndPassword(hash, []byte(current)) != nil {
		return ErrInvalidLogin
	}
	if _, err := tx.Exec(ctx, `UPDATE accounts SET password_hash=$2 WHERE login=$1`, a.Login, replacement); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM sessions WHERE login=$1`, a.Login); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
