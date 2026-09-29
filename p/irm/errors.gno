package irm

import "errors"

var (
	errKink    = errors.New("irm: kink must be strictly between 0 and 1")
	errTooHigh = errors.New("irm: curve exceeds the maximum annual rate")
)
