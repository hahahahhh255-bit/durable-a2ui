package concierge

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"google.golang.org/adk/v2/model"
	"google.golang.org/genai"
)

func TestDeepSeekModelFactoryModes(t *testing.T) {
	factory := NewResilientModelFactory()
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("OFFLINE_MODE", "false")
	if m, err := factory(t.Context(), ModelName); err == nil || m != nil {
		t.Fatal("live mode without credentials must fail")
	}
	t.Setenv("OFFLINE_MODE", "true")
	m, err := factory(t.Context(), ModelName)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := m.(*demoResilientLLM); !ok {
		t.Fatalf("explicit offline mode returned %T", m)
	}
}

func TestDeepSeekChatCompletionsToolRoundTrip(t *testing.T) {
	var visits atomic.Int32
	prompt := "Show the Durable Eats menu."
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/chat/completions" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var payload struct {
			Model    string
			Thinking struct{ Type string }
			Messages []struct {
				Role       string
				Content    any
				ToolCallID string `json:"tool_call_id"`
			}
			Tools []json.RawMessage
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if payload.Model != deepSeekModel || payload.Thinking.Type != "disabled" || len(payload.Tools) != 1 {
			t.Error("expected the Flash model, disabled thinking and one declared function")
		}
		if len(payload.Messages) == 0 || payload.Messages[0].Content != prompt {
			t.Error("the menu request must remain in the conversation")
		}
		w.Header().Set("Content-Type", "application/json")
		switch visits.Add(1) {
		case 1:
			io.WriteString(w, `{"id":"fixture-tool","object":"chat.completion","model":"deepseek-flash","choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"menu-call-1","type":"function","function":{"name":"get_menu","arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":14,"completion_tokens":5,"total_tokens":19}}`)
		case 2:
			last := payload.Messages[len(payload.Messages)-1]
			if last.Role != "tool" || last.ToolCallID != "menu-call-1" || !strings.Contains(last.Content.(string), "Tacos al Pastor") {
				t.Error("tool response was not mapped back to its call")
			}
			io.WriteString(w, `{"id":"fixture-answer","object":"chat.completion","model":"deepseek-flash","choices":[{"index":0,"message":{"role":"assistant","content":"Tacos al Pastor cost $11.50."},"finish_reason":"stop"}],"usage":{"prompt_tokens":29,"completion_tokens":10,"total_tokens":39}}`)
		default:
			t.Error("provider should be called once per model request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()

	m, err := newDeepSeekModel(t.Context(), server.URL, "local-test-fixture")
	if err != nil {
		t.Fatal(err)
	}
	config := &genai.GenerateContentConfig{
		Tools: []*genai.Tool{{FunctionDeclarations: []*genai.FunctionDeclaration{{
			Name: "get_menu", Description: "Read the menu.",
			ParametersJsonSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		}}}},
	}
	user := genai.NewContentFromText(prompt, genai.RoleUser)
	var toolCall *genai.Content
	request := &model.LLMRequest{Model: ModelName, Contents: []*genai.Content{user}, Config: config}
	for response, err := range m.GenerateContent(t.Context(), request, false) {
		if err != nil {
			t.Fatal(err)
		}
		if response.UsageMetadata == nil || response.UsageMetadata.TotalTokenCount != 19 {
			t.Fatal("first response usage was not propagated")
		}
		toolCall = response.Content
	}
	if request.Model != ModelName {
		t.Fatal("provider model selection must preserve the original workflow request")
	}
	if toolCall == nil || len(toolCall.Parts) != 1 || toolCall.Parts[0].FunctionCall == nil || toolCall.Parts[0].FunctionCall.Name != "get_menu" {
		t.Fatal("model response did not yield the native function call")
	}
	toolResult := &genai.Content{Role: genai.RoleUser, Parts: []*genai.Part{{FunctionResponse: &genai.FunctionResponse{
		ID: "menu-call-1", Name: "get_menu", Response: map[string]any{"item": "Tacos al Pastor", "price": 11.50},
	}}}}
	gotAnswer := false
	for response, err := range m.GenerateContent(t.Context(), &model.LLMRequest{Model: ModelName, Contents: []*genai.Content{user, toolCall, toolResult}, Config: config}, false) {
		if err != nil {
			t.Fatal(err)
		}
		gotAnswer = response.Content.Parts[0].Text == "Tacos al Pastor cost $11.50."
	}
	if !gotAnswer || visits.Load() != 2 {
		t.Fatal("the conversation did not complete its tool round trip")
	}
}

func TestDeepSeekProviderErrorDoesNotFallback(t *testing.T) {
	var visits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		visits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"error":{"message":"private diagnostic fixture","type":"invalid_request_error"}}`)
	}))
	defer server.Close()
	m, err := newDeepSeekModel(t.Context(), server.URL, "local-test-fixture")
	if err != nil {
		t.Fatal(err)
	}
	var message string
	req := &model.LLMRequest{Contents: []*genai.Content{genai.NewContentFromText("Show the menu.", genai.RoleUser)}}
	for response, err := range m.GenerateContent(t.Context(), req, false) {
		if response != nil || err == nil {
			t.Fatal("failed provider request must not produce a completion")
		}
		message = err.Error()
	}
	if message != "DeepSeek Chat Completions returned HTTP 401" || visits.Load() != 1 {
		t.Fatalf("expected a single sanitized provider failure, got %q", message)
	}
}

func TestDeepSeekLiveTextSmoke(t *testing.T) {
	if os.Getenv("DURABLE_DEEPSEEK_LIVE_TEST") != "1" {
		t.Skip("live DeepSeek test requires explicit opt-in")
	}
	if strings.EqualFold(os.Getenv("OFFLINE_MODE"), "true") {
		t.Fatal("live smoke test requires live mode")
	}
	m, err := NewResilientModelFactory()(t.Context(), ModelName)
	if err != nil {
		t.Fatal(err)
	}
	req := &model.LLMRequest{
		Contents: []*genai.Content{genai.NewContentFromText("Reply with only the word ready.", genai.RoleUser)},
		Config:   &genai.GenerateContentConfig{MaxOutputTokens: 64},
	}
	for response, err := range m.GenerateContent(t.Context(), req, false) {
		if err != nil {
			t.Fatal(err)
		}
		if response != nil && response.Content != nil && len(response.Content.Parts) > 0 && strings.EqualFold(strings.TrimSpace(response.Content.Parts[0].Text), "ready") {
			return
		}
	}
	t.Fatal("DeepSeek did not return the expected text")
}
